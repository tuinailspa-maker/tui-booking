import { decodeEncodedWords, decodeMimeEmail, decodeQuotedPrintable, looksQuotedPrintable } from "@/data/freshaMime";

export type FreshaEventType = "BOOKING_CREATED" | "BOOKING_RESCHEDULED" | "BOOKING_CANCELLED";
export type FreshaEventLabel = "created" | "rescheduled" | "cancelled";

export const DEFAULT_DURATION_MINUTES = 60;

export type AppointmentSnapshot = {
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
};

export type ParsedField = "eventType" | "technician" | "date" | "startTime" | "duration" | "bookingReference";

export type FreshaParseDiagnostics = {
  event: FreshaEventLabel;
  source: string;
  candidatesTried: number;
  foundFields: ParsedField[];
  missingFields: ParsedField[];
  technicianSource: "labeled" | "mention" | "fallback" | "none";
  durationSource: "range" | "explicit" | "previous" | "none";
  eventTypeSource: "subject" | "body" | "default";
  subject: string;
  textPreview: string;
};

export type ParsedFreshaEvent = {
  eventType: FreshaEventType;
  bookingReference: string | null;
  appointment: AppointmentSnapshot;
  oldAppointment: AppointmentSnapshot;
  decodedText: string;
  diagnostics: FreshaParseDiagnostics;
};

type CalendarDate = { year: number; month: number; day: number; index: number; endIndex: number };
type ClockTime = { hour: number; minute: number; index: number; endIndex: number; end?: { hour: number; minute: number } };
type Duration = { minutes: number; index: number };
type Mention = { name: string; index: number; labeled: boolean };
type SnapshotDetail = {
  snapshot: AppointmentSnapshot;
  hasDate: boolean;
  hasTime: boolean;
  technicianSource: FreshaParseDiagnostics["technicianSource"];
  durationSource: FreshaParseDiagnostics["durationSource"];
};

const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

const MERIDIEM = String.raw`(a\.?\s?m\.?|p\.?\s?m\.?)`;
const TECHNICIAN_LABEL = /(?:team\s*member|staff(?:\s*member)?|technician|tech|stylist|professional|employee|provider|artist|specialist|therapist|assigned\s*to|served\s*by|booked\s*with|with)\s*[:|\-]?\s*$/i;
const EMPTY_SNAPSHOT = (): AppointmentSnapshot => ({ technician: null, startAt: null, durationMinutes: null });

export function freshaEventLabel(eventType: FreshaEventType): FreshaEventLabel {
  if (eventType === "BOOKING_CANCELLED") return "cancelled";
  if (eventType === "BOOKING_RESCHEDULED") return "rescheduled";
  return "created";
}

function decodeEntities(value: string) {
  const named: Record<string, string> = {
    nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "-", mdash: "-", hellip: "...",
    rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', middot: "·", bull: "·", times: "x", zwnj: "", zwj: "",
  };
  return value
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_m, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d{1,7});?/g, (_m, dec: string) => safeCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (match, name: string) => named[name.toLowerCase()] ?? match);
}

function safeCodePoint(code: number) {
  try {
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
  } catch {
    return "";
  }
}

export function textFromHtml(html: string) {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<\/(p|div|tr|li|h[1-6]|table|section|header|footer|blockquote)\s*>/gi, "\n")
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<\/(td|th)\s*>/gi, " \t ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

function looksLikeHtml(value: string) {
  return /<(?:html|body|div|table|tr|td|p|br|span|a)\b[^>]*>/i.test(value);
}

function normalizeUnicode(value: string) {
  return value
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .replace(/[\u2010-\u2015\u2212]/g, "-");
}

function stripForwardedHeaders(text: string) {
  const forwardedSubjects: string[] = [];
  const lines = text.split("\n");
  const kept: string[] = [];
  let inHeaderBlock = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/^(?:\s*>)+\s?/, "");
    if (/^\s*-{2,}\s*(?:forwarded message|original message)\s*-{2,}\s*$/i.test(line) || /^\s*begin forwarded message\s*:?\s*$/i.test(line)) {
      inHeaderBlock = true;
      continue;
    }
    if (/^\s*on\s.{6,200}\swrote:\s*$/i.test(line)) continue;
    if (inHeaderBlock) {
      const header = line.match(/^\s*(from|sent|date|to|cc|bcc|subject|reply-to)\s*:\s*(.*)$/i);
      if (header) {
        if (header[1].toLowerCase() === "subject" && header[2].trim()) forwardedSubjects.push(header[2].trim());
        continue;
      }
      if (!line.trim()) continue;
      inHeaderBlock = false;
    }
    kept.push(line);
  }
  return { text: kept.join("\n"), forwardedSubjects };
}

function prepareBody(value: string, kind: "text" | "html" | "auto") {
  let text = value.replace(/\r\n?/g, "\n");
  if (looksQuotedPrintable(text)) text = decodeQuotedPrintable(text);
  if (kind === "html" || (kind === "auto" && looksLikeHtml(text))) text = textFromHtml(text);
  else text = decodeEntities(text);
  const links = [...value.matchAll(/https?:\/\/[^\s"'<>)]+/gi)].map((match) => match[0]);
  const stripped = stripForwardedHeaders(normalizeUnicode(text));
  const body = stripped.text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
  return { body, links, forwardedSubjects: stripped.forwardedSubjects };
}

function validDate(year: number, month: number, day: number) {
  if (!Number.isInteger(month) || month < 0 || month > 11) return false;
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day;
}

function inferYear(month: number, day: number, now = new Date()) {
  const year = now.getUTCFullYear();
  const candidate = Date.UTC(year, month, day);
  const dayMs = 24 * 60 * 60_000;
  if (candidate < now.getTime() - 60 * dayMs) return year + 1;
  if (candidate > now.getTime() + 300 * dayMs) return year - 1;
  return year;
}

function collectDates(text: string): CalendarDate[] {
  const dates: CalendarDate[] = [];
  const overlaps = (start: number, end: number) => dates.some((date) => start < date.endIndex && end > date.index);
  const withYear: { regex: RegExp; convert: (m: RegExpMatchArray) => { year: number; month: number; day: number } }[] = [
    { regex: /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, convert: (m) => ({ year: Number(m[1]), month: Number(m[2]) - 1, day: Number(m[3]) }) },
    {
      regex: /\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/g,
      convert: (m) => {
        const first = Number(m[1]);
        const second = Number(m[2]);
        return first > 12 ? { year: Number(m[3]), month: second - 1, day: first } : { year: Number(m[3]), month: first - 1, day: second };
      },
    },
    { regex: /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(20\d{2})\b/gi, convert: (m) => ({ year: Number(m[3]), month: MONTHS[m[1].toLowerCase()], day: Number(m[2]) }) },
    { regex: /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([A-Za-z]{3,9})\.?\s*,?\s*(20\d{2})\b/gi, convert: (m) => ({ year: Number(m[3]), month: MONTHS[m[2].toLowerCase()], day: Number(m[1]) }) },
  ];
  const withoutYear: { regex: RegExp; convert: (m: RegExpMatchArray) => { month: number; day: number } }[] = [
    { regex: /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?!\s*[:\d])/gi, convert: (m) => ({ month: MONTHS[m[1].toLowerCase()], day: Number(m[2]) }) },
    { regex: /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([A-Za-z]{3,9})\b\.?/gi, convert: (m) => ({ month: MONTHS[m[2].toLowerCase()], day: Number(m[1]) }) },
  ];

  for (const { regex, convert } of withYear) {
    for (const match of text.matchAll(regex)) {
      const values = convert(match);
      const index = match.index ?? 0;
      const endIndex = index + match[0].length;
      if (!validDate(values.year, values.month, values.day) || overlaps(index, endIndex)) continue;
      dates.push({ ...values, index, endIndex });
    }
  }
  for (const { regex, convert } of withoutYear) {
    for (const match of text.matchAll(regex)) {
      const values = convert(match);
      const index = match.index ?? 0;
      const endIndex = index + match[0].length;
      if (values.month === undefined || overlaps(index, endIndex)) continue;
      const year = inferYear(values.month, values.day);
      if (!validDate(year, values.month, values.day)) continue;
      dates.push({ year, ...values, index, endIndex });
    }
  }
  return dates.sort((left, right) => left.index - right.index);
}

function to24Hour(hour: number, minute: number, meridiem: string | undefined) {
  if (minute < 0 || minute > 59) return null;
  if (!meridiem) return hour >= 0 && hour <= 23 ? { hour, minute } : null;
  if (hour < 1 || hour > 12) return null;
  const pm = meridiem.toLowerCase().startsWith("p");
  if (pm && hour !== 12) return { hour: hour + 12, minute };
  if (!pm && hour === 12) return { hour: 0, minute };
  return { hour, minute };
}

function collectTimes(text: string): ClockTime[] {
  const result: ClockTime[] = [];
  const range = new RegExp(
    String.raw`\b(\d{1,2})(?::([0-5]\d))?\s*(?:${MERIDIEM}(?![a-z]))?\s*(?:-|to|until|till)\s*(\d{1,2})(?::([0-5]\d))?\s*(?:${MERIDIEM}(?![a-z]))?(?![\d:])`,
    "gi",
  );
  for (const match of text.matchAll(range)) {
    const [, startHour, startMinute, startMeridiem, endHour, endMinute, endMeridiem] = match;
    if (!(startMinute || startMeridiem) || !(endMinute || endMeridiem)) continue;
    const end = to24Hour(Number(endHour), Number(endMinute ?? 0), endMeridiem);
    let start = to24Hour(Number(startHour), Number(startMinute ?? 0), startMeridiem ?? endMeridiem);
    if (!end || !start) continue;
    if (!startMeridiem && endMeridiem && start.hour * 60 + start.minute > end.hour * 60 + end.minute) {
      start = to24Hour(Number(startHour), Number(startMinute ?? 0), endMeridiem.toLowerCase().startsWith("p") ? "am" : "pm") ?? start;
    }
    const index = match.index ?? 0;
    result.push({ ...start, end, index, endIndex: index + match[0].length });
  }

  const single = new RegExp(String.raw`\b(\d{1,2})(?::([0-5]\d))?\s*${MERIDIEM}(?![a-z])|\b([01]?\d|2[0-3]):([0-5]\d)(?![\d:])`, "gi");
  for (const match of text.matchAll(single)) {
    const index = match.index ?? 0;
    const endIndex = index + match[0].length;
    if (result.some((time) => index < time.endIndex && endIndex > time.index)) continue;
    const time = match[3]
      ? to24Hour(Number(match[1]), Number(match[2] ?? 0), match[3])
      : to24Hour(Number(match[4]), Number(match[5]), undefined);
    if (time) result.push({ ...time, index, endIndex });
  }
  return result.sort((left, right) => left.index - right.index);
}

function ignoredDurationContext(text: string, index: number, endIndex: number) {
  const before = text.slice(Math.max(0, index - 30), index);
  const after = text.slice(endIndex, endIndex + 20);
  return /(?:within|before|prior to|notice|up to|at least|less than|more than|reminder|in|every)\s*$/i.test(before)
    || /^\s*(?:before|prior|notice|in advance|ahead|late|early|ago|grace|of notice)/i.test(after);
}

function collectDurations(text: string): Duration[] {
  const result: Duration[] = [];
  const spans: [number, number][] = [];
  const hours = /\b(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:h|hr|hrs|hour|hours)(?![a-z])(?:\s*(?:and\s*)?(\d{1,2})\s*(?:m|min|mins|minute|minutes)(?![a-z]))?/gi;
  for (const match of text.matchAll(hours)) {
    const index = match.index ?? 0;
    const endIndex = index + match[0].length;
    spans.push([index, endIndex]);
    if (ignoredDurationContext(text, index, endIndex)) continue;
    result.push({ minutes: Math.round(Number(match[1].replace(",", ".")) * 60) + Number(match[2] ?? 0), index });
  }
  const minutes = /\b(\d{1,3})\s*(?:m|min|mins|minute|minutes)(?![a-z])/gi;
  for (const match of text.matchAll(minutes)) {
    const index = match.index ?? 0;
    const endIndex = index + match[0].length;
    if (spans.some(([start, end]) => index >= start && index < end)) continue;
    if (ignoredDurationContext(text, index, endIndex)) continue;
    result.push({ minutes: Number(match[1]), index });
  }
  return result
    .filter((duration) => duration.minutes >= 10 && duration.minutes <= 8 * 60)
    .sort((left, right) => left.index - right.index);
}

function localDateTimeToIso(date: CalendarDate, time: { hour: number; minute: number }, timeZone: string): string | null {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const requested = Date.UTC(date.year, date.month, date.day, time.hour, time.minute);
    let candidate = requested;
    for (let index = 0; index < 4; index += 1) {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(candidate)).map((part) => [part.type, Number(part.value)]));
      const observed = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
      candidate += requested - observed;
    }
    const verified = Object.fromEntries(formatter.formatToParts(new Date(candidate)).map((part) => [part.type, Number(part.value)]));
    if (verified.year !== date.year || verified.month !== date.month + 1 || verified.day !== date.day || verified.hour !== time.hour || verified.minute !== time.minute) return null;
    return new Date(candidate).toISOString();
  } catch {
    return null;
  }
}

function configuredTechnicians() {
  const configured = process.env.FRESHA_TECHNICIAN_NAMES?.split(",").map((name) => name.trim()).filter(Boolean);
  return configured?.length ? configured : ["Nana", "Jenny", "Melika"];
}

function technicianMentions(text: string): Mention[] {
  const matches: Mention[] = [];
  for (const name of configuredTechnicians()) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matcher = new RegExp(`(^|[^\\p{L}@.])(${escaped})(?![\\p{L}@])`, "giu");
    for (const match of text.matchAll(matcher)) {
      const index = (match.index ?? 0) + match[1].length;
      const before = text.slice(Math.max(0, index - 40), index).replace(/\s+/g, " ");
      matches.push({ name, index, labeled: TECHNICIAN_LABEL.test(before) });
    }
  }
  return matches.sort((left, right) => left.index - right.index);
}

function preferredMention(mentions: Mention[]) {
  return mentions.find((mention) => mention.labeled) ?? mentions[0] ?? null;
}

function analyzeText(text: string, timeZone: string, fallbackTechnician: string | null = null): SnapshotDetail {
  const dates = collectDates(text);
  const times = collectTimes(text);
  const date = dates[0];
  const time = date
    ? times.find((candidate) => Math.abs(candidate.index - date.endIndex) <= 200 || Math.abs(date.index - candidate.endIndex) <= 200) ?? times[0]
    : times[0];

  let durationMinutes: number | null = null;
  let durationSource: SnapshotDetail["durationSource"] = "none";
  if (time?.end) {
    let end = time.end.hour * 60 + time.end.minute;
    const start = time.hour * 60 + time.minute;
    if (end <= start) end += 24 * 60;
    const elapsed = end - start;
    if (elapsed >= 10 && elapsed <= 8 * 60) {
      durationMinutes = elapsed;
      durationSource = "range";
    }
  }
  if (durationMinutes === null) {
    const durations = collectDurations(text);
    const anchor = time?.index ?? date?.index ?? 0;
    const nearest = [...durations].sort((left, right) => Math.abs(left.index - anchor) - Math.abs(right.index - anchor))[0];
    if (nearest) {
      durationMinutes = nearest.minutes;
      durationSource = "explicit";
    }
  }

  const mention = preferredMention(technicianMentions(text));
  const technician = mention?.name ?? fallbackTechnician;
  return {
    snapshot: {
      technician,
      startAt: date && time ? localDateTimeToIso(date, time, timeZone) : null,
      durationMinutes,
    },
    hasDate: Boolean(date),
    hasTime: Boolean(time),
    technicianSource: mention ? (mention.labeled ? "labeled" : "mention") : technician ? "fallback" : "none",
    durationSource,
  };
}

function labeledAppointmentSections(text: string) {
  const label = /\b(?:(previous|original|old|new|updated|current|rescheduled)[ \t]+(?:appointment|booking|date[ \t]*(?:&|and)[ \t]*time|date|time)(?:[ \t]+(?:details|time|date))?|(was|now)(?=[ \t]*:))[ \t]*[:\-]?/gi;
  const matches = [...text.matchAll(label)].map((match) => ({
    kind: /^(?:previous|original|old|was)$/i.test(match[1] ?? match[2] ?? "") ? "old" as const : "new" as const,
    labelStart: match.index ?? 0,
    contentStart: (match.index ?? 0) + match[0].length,
  }));
  let oldText: string | null = null;
  let newText: string | null = null;
  for (let index = 0; index < matches.length; index += 1) {
    const current = matches[index];
    const next = matches[index + 1];
    const section = text.slice(current.contentStart, next?.labelStart);
    if (current.kind === "old" && oldText === null) oldText = section;
    if (current.kind === "new") newText = section;
  }
  return { oldText, newText };
}

function fromToSections(text: string) {
  const from = /\b(?:reschedul\w*|moved|changed|updated)\b[\s\S]{0,120}?\bfrom\b/i.exec(text);
  if (!from || from.index === undefined) return null;
  const fromIndex = from.index + from[0].length;
  const tail = text.slice(fromIndex, fromIndex + 500);
  const to = /\bto\b(?!\s*\d{1,2}(?::\d{2})?\s*(?:a\.?\s?m|p\.?\s?m)?\s*(?:\n|$))/i.exec(tail) ?? /\bto\b/i.exec(tail);
  if (!to || to.index === undefined) return null;
  const toIndex = fromIndex + to.index;
  return { oldText: text.slice(fromIndex, toIndex), newText: text.slice(toIndex + to[0].length) };
}

function eventTypeFor(subject: string, body: string): { eventType: FreshaEventType; source: FreshaParseDiagnostics["eventTypeSource"] } {
  if (/\bcancel(?:l?ed|lation|s)?\b/i.test(subject) && !/\bpolicy\b/i.test(subject)) return { eventType: "BOOKING_CANCELLED", source: "subject" };
  if (/\breschedul\w*|\bmoved\b|\bchanged\b|\bupdated\b|\bamended\b|\bmodified\b/i.test(subject)) return { eventType: "BOOKING_RESCHEDULED", source: "subject" };
  if (/\bnew (?:booking|appointment)\b|\bbooked\b|\bconfirm(?:ed|ation)\b/i.test(subject)) return { eventType: "BOOKING_CREATED", source: "subject" };

  if (/\b(?:appointment|booking)\s+(?:has\s+been\s+|was\s+|is\s+)?cancel(?:l?ed)\b|\bhas been cancel(?:l?ed)\b|\bcancel(?:l?ed)\s+(?:their|the|an?|this|your)\s+(?:appointment|booking)\b|\b(?:appointment|booking)\s+cancell?ation\b|\bcancellation (?:confirmed|confirmation|notice|of)\b/i.test(body)) {
    return { eventType: "BOOKING_CANCELLED", source: "body" };
  }
  if (/\breschedul\w*\b|\b(?:appointment|booking)\s+(?:has\s+been\s+|was\s+)?(?:moved|changed|updated)\b|\bmoved (?:the |their |an? )?(?:appointment|booking)\b|\bnew appointment (?:time|date)\b/i.test(body)) {
    return { eventType: "BOOKING_RESCHEDULED", source: "body" };
  }
  if (/\bnew (?:booking|appointment)\b|\bbooked\b/i.test(body)) return { eventType: "BOOKING_CREATED", source: "body" };
  return { eventType: "BOOKING_CREATED", source: "default" };
}

function extractReference(text: string, links: string[]) {
  const patterns = [
    /\b(?:booking|appointment|reservation|confirmation|order)\s*(?:ref(?:erence)?|id|number|no\.?|code)?\s*[:#.\-]?\s*#?\s*([A-Z0-9][A-Z0-9-]{3,39})\b/gi,
    /\bref(?:erence)?\.?(?:\s*(?:no\.?|number|code|id))?\s*[:#.\-]\s*#?\s*([A-Z0-9][A-Z0-9-]{3,39})\b/gi,
    /(?:^|\s)#\s?([A-Z0-9][A-Z0-9-]{4,39})\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1];
      if (/\d/.test(value) && value.replace(/-/g, "").length >= 5) return value.toUpperCase();
    }
  }
  for (const link of links) {
    const match = link.match(/fresha\.com\/[^\s"'<>]*?\/(?:appointments?|bookings?)\/([A-Za-z0-9-]{5,40})/i);
    if (match && /\d/.test(match[1])) return match[1].toUpperCase();
  }
  return null;
}

type Candidate = { source: string; body: string; links: string[]; forwardedSubjects: string[] };

function parseCandidate(subject: string, candidate: Candidate, timeZone: string) {
  const subjects = [subject, ...candidate.forwardedSubjects].filter(Boolean).join("\n");
  const text = `${subjects}\n${candidate.body}`;
  const { eventType, source: eventTypeSource } = eventTypeFor(subjects, candidate.body);
  const mentions = technicianMentions(text);
  const primaryTech = preferredMention(mentions)?.name ?? null;
  const reference = extractReference(text, candidate.links);

  let appointment: AppointmentSnapshot;
  let oldAppointment: AppointmentSnapshot;
  let detail: SnapshotDetail;

  if (eventType === "BOOKING_RESCHEDULED") {
    const sections = labeledAppointmentSections(text);
    const transition = fromToSections(text);
    const oldText = sections.oldText ?? transition?.oldText ?? null;
    const newText = sections.newText ?? transition?.newText ?? null;
    oldAppointment = oldText ? analyzeText(oldText, timeZone, mentions[0]?.name ?? null).snapshot : EMPTY_SNAPSHOT();
    detail = newText
      ? analyzeText(newText, timeZone, mentions.at(-1)?.name ?? primaryTech)
      : sections.oldText
        ? { snapshot: EMPTY_SNAPSHOT(), hasDate: false, hasTime: false, technicianSource: "none", durationSource: "none" }
        : analyzeText(text, timeZone, primaryTech);
    appointment = detail.snapshot;

    if (!newText && !sections.oldText && !transition) {
      const dates = collectDates(text);
      const times = collectTimes(text);
      const durations = collectDurations(text);
      if (times.length > 1 && dates.length >= 1) {
        oldAppointment.startAt = localDateTimeToIso(dates[0], times[0], timeZone);
        appointment.startAt = localDateTimeToIso(dates.at(-1)!, times.at(-1)!, timeZone);
        detail.hasDate = true;
        detail.hasTime = true;
        const lastTime = times.at(-1)!;
        if (lastTime.end) {
          let end = lastTime.end.hour * 60 + lastTime.end.minute;
          const start = lastTime.hour * 60 + lastTime.minute;
          if (end <= start) end += 24 * 60;
          appointment.durationMinutes = end - start;
          detail.durationSource = "range";
        }
      }
      if (durations.length > 1 && detail.durationSource !== "range") {
        oldAppointment.durationMinutes = durations[0].minutes;
        appointment.durationMinutes = durations.at(-1)!.minutes;
        detail.durationSource = "explicit";
      }
      if (mentions.length > 1 && mentions[0].name !== mentions.at(-1)!.name) {
        oldAppointment.technician = mentions[0].name;
        appointment.technician = mentions.at(-1)!.name;
      }
    }
    if (appointment.durationMinutes === null && oldAppointment.durationMinutes !== null) {
      appointment.durationMinutes = oldAppointment.durationMinutes;
      detail.durationSource = "previous";
    }
  } else {
    detail = analyzeText(text, timeZone, primaryTech);
    appointment = detail.snapshot;
    oldAppointment = eventType === "BOOKING_CANCELLED" ? { ...appointment } : EMPTY_SNAPSHOT();
  }

  const found: ParsedField[] = ["eventType"];
  if (appointment.technician) found.push("technician");
  if (detail.hasDate) found.push("date");
  if (detail.hasTime) found.push("startTime");
  if (appointment.durationMinutes !== null) found.push("duration");
  if (reference) found.push("bookingReference");
  const allFields: ParsedField[] = ["eventType", "technician", "date", "startTime", "duration", "bookingReference"];
  const score = (appointment.technician ? 3 : 0) + (detail.hasDate ? 3 : 0) + (detail.hasTime ? 3 : 0) + (appointment.startAt ? 2 : 0)
    + (appointment.durationMinutes !== null ? 1 : 0) + (reference ? 1 : 0) + (eventTypeSource !== "default" ? 1 : 0);

  return {
    score,
    result: {
      eventType,
      bookingReference: reference,
      appointment,
      oldAppointment,
      decodedText: text,
      diagnostics: {
        event: freshaEventLabel(eventType),
        source: candidate.source,
        candidatesTried: 0,
        foundFields: found,
        missingFields: allFields.filter((field) => !found.includes(field)),
        technicianSource: detail.technicianSource,
        durationSource: detail.durationSource,
        eventTypeSource,
        subject: subjects.replace(/\s+/g, " ").slice(0, 200),
        textPreview: candidate.body.replace(/\s+/g, " ").slice(0, 600),
      },
    } satisfies ParsedFreshaEvent,
  };
}

export function parseFreshaEmail(input: { subject?: string; text?: string; html?: string; raw?: string }, timeZone: string): ParsedFreshaEvent {
  const candidates: Candidate[] = [];
  const push = (source: string, value: string | undefined, kind: "text" | "html" | "auto") => {
    if (!value?.trim()) return;
    const prepared = prepareBody(value, kind);
    if (prepared.body && !candidates.some((candidate) => candidate.body === prepared.body)) candidates.push({ source, ...prepared });
  };

  const mimeSources = [input.raw, input.text].filter((value): value is string => Boolean(value?.trim()));
  let mimeSubject = "";
  let rawWasMime = false;
  for (const value of mimeSources) {
    const mime = decodeMimeEmail(value);
    if (!mime.isMime) continue;
    rawWasMime = value === input.raw;
    mimeSubject = [mime.subject, ...mime.innerSubjects].filter(Boolean).join("\n");
    push("mime:text/plain", mime.textParts.join("\n\n"), "auto");
    push("mime:text/html", mime.htmlParts.join("\n"), "html");
    break;
  }
  push("text", input.text, "auto");
  push("html", input.html, "html");
  if (!rawWasMime) push("raw", input.raw, "auto");

  const subjectParts = [decodeEncodedWords(input.subject?.trim() ?? ""), ...mimeSubject.split("\n")].map((part) => part.trim()).filter(Boolean);
  const subject = normalizeUnicode([...new Set(subjectParts)].join("\n"));
  if (!candidates.length) candidates.push({ source: "subject-only", body: "", links: [], forwardedSubjects: [] });

  let best: ReturnType<typeof parseCandidate> | null = null;
  for (const candidate of candidates) {
    const parsed = parseCandidate(subject, candidate, timeZone);
    if (!best || parsed.score > best.score) best = parsed;
  }
  best!.result.diagnostics.candidatesTried = candidates.length;
  return best!.result;
}
