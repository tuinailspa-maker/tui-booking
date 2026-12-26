import { extractFreshaBookingDetails, extractFreshaServiceGroup, type FreshaCustomer, type FreshaDetailsDiagnostics, type FreshaService } from "@/data/freshaBookingDetails";
import { resolveMenuServices, serviceGroupDurationMinutes, type MenuMatchDiagnostics } from "@/data/freshaMenuMatch";
import { decodeLooseQuotedPrintable } from "@/data/freshaMime";
import { extractInlineCalendar, parseFreshaCalendar } from "@/data/freshaIcs";

export type FreshaEventType = "BOOKING_CREATED" | "BOOKING_RESCHEDULED" | "BOOKING_CANCELLED";

export type AppointmentSnapshot = {
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
};

export type FreshaParseDiagnostics = {
  bodySource: "text" | "html" | "raw" | "empty";
  bodyLength: number;
  language: "en" | "fr";
  eventTypeSource: "subject" | "body" | "default";
  forwardedHeaderLinesStripped: number;
  greetingLinesStripped: number;
  dateCandidates: number;
  timeCandidates: number;
  slotsWithTime: number;
  yearInferred: boolean;
  durationSource: "range" | "explicit" | "inherited" | "services" | "group" | "default" | "ics" | "none";
  /** Fresha calendar invite (.ics); its DTSTART/DTEND override times scraped from the body. */
  calendar: { found: boolean; startAt: string | null; durationMinutes: number | null; cancelled: boolean; usedForDetails: boolean };
  relativeDate: "today" | "tomorrow" | null;
  weekdayDate: { weekday: string; offsetDays: number; rolledForwardWeek: boolean } | null;
  servicesDuration: { services: number; withDuration: number; totalMinutes: number; used: boolean } | null;
  technicianSource: "context" | "mention" | "none";
  sectionMode: "labels" | "from_to" | "sequence" | "single";
  menuMatch: MenuMatchDiagnostics;
  missing: string[];
};

export type ParsedFreshaEvent = {
  eventType: FreshaEventType;
  bookingReference: string | null;
  appointment: AppointmentSnapshot;
  oldAppointment: AppointmentSnapshot;
  customer: FreshaCustomer;
  services: FreshaService[];
  notes: string | null;
  diagnostics: FreshaParseDiagnostics;
  detailsDiagnostics: FreshaDetailsDiagnostics;
};

/**
 * Fresha sends one email per guest when a client books for several people ("Guest 1", "Guest 2").
 * Returns that guest number only when the email names exactly one, so a combined summary is never split.
 */
export function freshaGuestNumber(...parts: (string | null | undefined)[]) {
  const text = parts.filter(Boolean).join("\n").replace(/<[^>]+>/g, " ");
  const numbers = new Set<number>();
  for (const match of text.matchAll(/\b(?:guest|invit[ée]e?|kh[áa]ch)\s*#?\s*(\d{1,2})\b(?!\s*(?:guests|invit|kh[áa]ch|people|personnes))/gi)) {
    const value = Number(match[1]);
    if (value >= 1 && value <= 20) numbers.add(value);
  }
  return numbers.size === 1 ? [...numbers][0] : null;
}

export function freshaGuestReference(reference: string | null, guest: number | null) {
  return reference && guest ? `${reference}-G${guest}` : reference;
}

type Language = "en" | "fr";
type CalendarDate = {
  year: number;
  month: number;
  day: number;
  index: number;
  endIndex: number;
  yearInferred: boolean;
  relative?: "today" | "tomorrow";
  weekday?: { name: string; offsetDays: number; rolledForwardWeek: boolean };
};
type ClockTime = { hour: number; minute: number; index: number; endIndex: number };
type Duration = { minutes: number; index: number; endIndex: number };
type Slot = {
  date: CalendarDate;
  start: ClockTime | null;
  durationMinutes: number | null;
  durationSource: "range" | "explicit" | "none";
  startIso: string | null;
};
type SnapshotResult = {
  snapshot: AppointmentSnapshot;
  durationSource: "range" | "explicit" | "none";
  technicianSource: "context" | "mention" | "none";
  yearInferred: boolean;
};

const DEFAULT_TIME_ZONE = "America/Toronto";

const MONTHS: Record<string, number> = {
  jan: 0, january: 0, janv: 0, janvier: 0,
  feb: 1, february: 1, fev: 1, fevr: 1, fevrier: 1,
  mar: 2, march: 2, mars: 2,
  apr: 3, april: 3, avr: 3, avril: 3,
  may: 4, mai: 4,
  jun: 5, june: 5, juin: 5,
  jul: 6, july: 6, juil: 6, juillet: 6,
  aug: 7, august: 7, aout: 7,
  sep: 8, sept: 8, september: 8, septembre: 8,
  oct: 9, october: 9, octobre: 9,
  nov: 10, november: 10, novembre: 10,
  dec: 11, december: 11, decembre: 11,
};

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"',
  ndash: "–", mdash: "—", middot: "·", bull: "•", hellip: "...",
  eacute: "é", egrave: "è", ecirc: "ê", agrave: "à", acirc: "â", ccedil: "ç", ocirc: "ô", ucirc: "û", icirc: "î", euml: "ë",
  Eacute: "É", Agrave: "À",
};

export function resolveSpaTimeZone(...candidates: (string | undefined)[]) {
  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (!value) continue;
    try {
      new Intl.DateTimeFormat("en-CA", { timeZone: value });
      return { timeZone: value, valid: true as const, rejected: [] as string[] };
    } catch {
      continue;
    }
  }
  const rejected = candidates.map((candidate) => candidate?.trim()).filter((value): value is string => Boolean(value));
  return { timeZone: DEFAULT_TIME_ZONE, valid: rejected.length === 0, rejected };
}

function decodeEntities(value: string) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function textFromHtml(html: string) {
  return decodeEntities(
    html
      .replace(/<(script|style|head|title)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\/(p|div|tr|li|h[1-6]|table|section|td|th)\s*>/gi, "\n")
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  );
}

function tidy(value: string) {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00a0\u202f\u2007]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function normalizeForMatching(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[’‘]/g, "'");
}

const HEADER_LINE = /^(?:>\s*)*\*?(?:from|sent|date|to|cc|bcc|subject|reply-to|de|envoye|a|objet)\*?\s*:/i;
const FORWARD_MARKER = /^(?:>\s*)*(?:-{2,}\s*(?:forwarded message|original message|message transfere|message d'origine)\s*-{2,}|begin forwarded message:?|debut du message reexpedie\s*:?)\s*$/i;

const HEADER_KEY = /^(?:>\s*)*\*?(from|sent|date|to|cc|bcc|subject|reply-to|de|envoye|envoy\u00e9|a|\u00e0|objet)\*?\s*:\s*(.*)$/i;
const ADDRESS_HEADER = /^(?:from|to|cc|bcc|reply-to|de|a|\u00e0)$/i;
const DATE_HEADER = /^(?:date|sent|envoye|envoy\u00e9)$/i;
// Gmail/Outlook "Date:" values ("Mon, Dec 14, 2026 at 10:02 AM", "14 Dec 2026 10:02:33 -0500") are when
// the email was sent, never the appointment, so they must not feed the date/time collectors.
const MAIL_DATE_VALUE = /^(?:mon|tue|wed|thu|fri|sat|sun|lun|mar|mer|jeu|ven|sam|dim)\.?,|\d{1,2}:\d{2}:\d{2}|[+-]\d{4}\b|\b(?:gmt|utc|est|edt)\b/i;

function headerKey(line: string) {
  const match = HEADER_KEY.exec(line.trim());
  return match ? { key: match[1].toLowerCase(), value: match[2].trim() } : null;
}

function isStandaloneMailHeader(line: string) {
  const header = headerKey(line);
  if (!header) return false;
  if (ADDRESS_HEADER.test(header.key)) return /@|<[^>]*>/.test(header.value);
  if (DATE_HEADER.test(header.key)) return MAIL_DATE_VALUE.test(header.value);
  return false;
}

/** Collects a header block, including a value that wraps onto the line after a bare "From:" label. */
function readHeaderBlock(lines: string[], start: number) {
  const keys = new Set<string>();
  let cursor = start;
  while (cursor < lines.length) {
    const trimmed = lines[cursor].trim();
    const header = headerKey(trimmed);
    if (!header) break;
    keys.add(header.key);
    cursor += 1;
    if (!header.value && cursor < lines.length && lines[cursor].trim() && !headerKey(lines[cursor])) cursor += 1;
  }
  return { keys, end: cursor };
}

function stripForwardedHeaders(text: string) {
  const lines = text.split("\n");
  const kept: string[] = [];
  let stripped = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (FORWARD_MARKER.test(line.trim())) {
      stripped += 1;
      let cursor = index + 1;
      while (cursor < lines.length && !lines[cursor].trim()) cursor += 1;
      const block = readHeaderBlock(lines, cursor);
      stripped += block.end - (index + 1);
      index = block.end - 1;
      continue;
    }
    if (HEADER_LINE.test(line.trim())) {
      const block = readHeaderBlock(lines, index);
      const keys = [...block.keys];
      const hasSender = keys.some((key) => /^(?:from|de)$/.test(key));
      const hasMeta = keys.some((key) => DATE_HEADER.test(key) || /^(?:subject|objet|to|a|\u00e0)$/.test(key));
      if (keys.length >= 2 && hasSender && hasMeta) {
        stripped += block.end - index;
        index = block.end - 1;
        continue;
      }
      if (isStandaloneMailHeader(line)) {
        stripped += 1;
        continue;
      }
    }
    kept.push(line.replace(/^(?:>\s*)+/, ""));
  }
  return { text: kept.join("\n"), stripped };
}

// "Hi Jenny," / "Bonjour Jenny," address the salon account, not the technician doing the booking.
const GREETING_PREFIX = /^(?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|all[o\u00f4]|ch[e\u00e8]re?)\b[^\n,!:.]{0,60}[,!:.]\s*/i;
const GREETING_ONLY = /^(?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|all[o\u00f4]|ch[e\u00e8]re?)(?:\s+[^\s,!:.]+){0,4}\s*$/i;

function stripGreetings(text: string) {
  let stripped = 0;
  const lines = text.split("\n").flatMap((line) => {
    const trimmed = line.trim();
    if (GREETING_ONLY.test(trimmed)) {
      stripped += 1;
      return [];
    }
    const prefix = GREETING_PREFIX.exec(trimmed);
    if (prefix) {
      stripped += 1;
      const rest = trimmed.slice(prefix[0].length);
      return rest ? [rest] : [];
    }
    return [line];
  });
  return { text: lines.join("\n"), stripped };
}

function detectLanguage(text: string): Language {
  const french = text.match(/\b(rendez-vous|reservation|reserve|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|janvier|fevrier|avril|juillet|aout|septembre|octobre|novembre|decembre|avec|nouveau|nouvelle|annule|heure)\b/gi)?.length ?? 0;
  const english = text.match(/\b(appointment|booking|booked|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|april|july|august|with|new|cancelled|canceled)\b/gi)?.length ?? 0;
  return french > english ? "fr" : "en";
}

function inferYear(month: number, day: number, now: Date) {
  const floor = now.getTime() - 60 * 24 * 60 * 60_000;
  for (const year of [now.getUTCFullYear() - 1, now.getUTCFullYear(), now.getUTCFullYear() + 1]) {
    const candidate = Date.UTC(year, month, day, 23, 59);
    if (candidate >= floor) return year;
  }
  return now.getUTCFullYear();
}

function localCalendarDay(now: Date, timeZone: string, offsetDays: number) {
  let parts: Record<string, number>;
  try {
    parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
        .formatToParts(now)
        .map((part) => [part.type, Number(part.value)]),
    );
  } catch {
    return null;
  }
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offsetDays));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate() };
}

const RELATIVE_DATE = /\b(today|tonight|tomorrow|aujourd['’ ]?hui|ce soir|demain)\b/gi;

const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0, dimanche: 0, dim: 0,
  monday: 1, mon: 1, lundi: 1, lun: 1,
  tuesday: 2, tue: 2, tues: 2, mardi: 2, mar: 2,
  wednesday: 3, wed: 3, mercredi: 3, mer: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, jeudi: 4, jeu: 4,
  friday: 5, fri: 5, vendredi: 5, ven: 5,
  saturday: 6, sat: 6, samedi: 6, sam: 6,
};
const WEEKDAY_WITH_TIME = new RegExp(
  `\\b(${Object.keys(WEEKDAYS).sort((left, right) => right.length - left.length).join("|")})\\b\\.?` +
    `(?=[\\s,]*(?:at\\s+|a\\s+|@\\s*|-\\s*)?(?:1\\d|2[0-3]|0?[1-9])(?:\\s?[:.h]\\s?[0-5]\\d|\\s?h\\b|\\s*[ap]\\.?\\s?m\\b))`,
  "gi",
);
// A same-day weekday whose time is this far before the email was sent means next week's occurrence.
// The grace keeps a just-booked slot (or a delayed forward) from jumping a week ahead.
const SAME_DAY_GRACE_MS = 2 * 60 * 60_000;

function collectDates(text: string, language: Language, now: Date, timeZone: string = DEFAULT_TIME_ZONE): CalendarDate[] {
  const found: CalendarDate[] = [];
  // Fresha's notification emails often say "Today, 1:15 PM" / "Demain à 13 h 15" instead of a calendar date.
  // The day is resolved in the spa time zone, not UTC, so late-evening emails are not shifted a day.
  for (const match of text.matchAll(RELATIVE_DATE)) {
    const relative = /^(?:tomorrow|demain)$/i.test(match[1]) ? "tomorrow" as const : "today" as const;
    const resolved = localCalendarDay(now, timeZone, relative === "tomorrow" ? 1 : 0);
    if (!resolved) continue;
    const index = match.index ?? 0;
    found.push({ ...resolved, index, endIndex: index + match[0].length, yearInferred: false, relative });
  }
  const add = (match: RegExpMatchArray, year: number | null, month: number | undefined, day: number) => {
    if (month === undefined || !Number.isInteger(month) || month < 0 || month > 11) return;
    const resolvedYear = year ?? inferYear(month, day, now);
    const check = new Date(Date.UTC(resolvedYear, month, day));
    if (check.getUTCFullYear() !== resolvedYear || check.getUTCMonth() !== month || check.getUTCDate() !== day) return;
    const index = match.index ?? 0;
    found.push({ year: resolvedYear, month, day, index, endIndex: index + match[0].length, yearInferred: year === null });
  };

  for (const match of text.matchAll(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g)) {
    add(match, Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }
  for (const match of text.matchAll(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/g)) {
    const first = Number(match[1]);
    const second = Number(match[2]);
    const dayFirst = first > 12 || (language === "fr" && second <= 12);
    add(match, Number(match[3]), (dayFirst ? second : first) - 1, dayFirst ? first : second);
  }
  for (const match of text.matchAll(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?!\s*(?::|h\s*\d|[.,]\d))(?:,?\s+(20\d{2})\b)?/g)) {
    const month = MONTHS[match[1].toLowerCase()];
    if (month === undefined) continue;
    add(match, match[3] ? Number(match[3]) : null, month, Number(match[2]));
  }
  for (const match of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th|er)?\s+(?:de\s+)?([A-Za-z]{3,9})\b\.?(?:,?\s+(20\d{2})\b)?/g)) {
    const month = MONTHS[match[2].toLowerCase()];
    if (month === undefined) continue;
    add(match, match[3] ? Number(match[3]) : null, month, Number(match[1]));
  }

  // "Monday, 1:15 PM" / "lundi à 13 h 15": only a weekday followed by a time counts, so "Mar 14" (March) or a
  // weekday that merely prefixes a full date ("Monday, 14 Dec 2026") is left to the calendar-date matchers above.
  const reference = localCalendarDay(now, timeZone, 0);
  if (reference) {
    const referenceDow = new Date(Date.UTC(reference.year, reference.month, reference.day)).getUTCDay();
    for (const match of text.matchAll(WEEKDAY_WITH_TIME)) {
      const index = match.index ?? 0;
      const endIndex = index + match[1].length;
      const nearby = found.some((date) => date.index < endIndex + 40 && date.endIndex > index - 5);
      if (nearby) continue;
      const target = WEEKDAYS[match[1].toLowerCase()];
      const offsetDays = (target - referenceDow + 7) % 7;
      const resolved = localCalendarDay(now, timeZone, offsetDays);
      if (!resolved) continue;
      found.push({
        ...resolved,
        index,
        endIndex,
        yearInferred: false,
        weekday: { name: WEEKDAY_NAMES[target], offsetDays, rolledForwardWeek: false },
      });
    }
  }

  found.sort((left, right) => left.index - right.index || (right.endIndex - right.index) - (left.endIndex - left.index));
  const result: CalendarDate[] = [];
  for (const date of found) {
    const previous = result.at(-1);
    if (previous && date.index < previous.endIndex) continue;
    result.push(date);
  }
  return result;
}

function collectTimes(text: string): ClockTime[] {
  const found: ClockTime[] = [];
  const push = (match: RegExpMatchArray, hour: number, minute: number) => {
    const index = match.index ?? 0;
    found.push({ hour, minute, index, endIndex: index + match[0].length });
  };
  for (const match of text.matchAll(/\b(1[0-2]|0?[1-9])(?:[:.h](\d{2}))?\s*([ap])\.?\s?m\b\.?/gi)) {
    let hour = Number(match[1]);
    const minute = Number(match[2] ?? 0);
    if (minute > 59) continue;
    const meridiem = match[3].toLowerCase();
    if (meridiem === "p" && hour !== 12) hour += 12;
    if (meridiem === "a" && hour === 12) hour = 0;
    push(match, hour, minute);
  }
  for (const match of text.matchAll(/(?<![:\d])\b([01]?\d|2[0-3]):([0-5]\d)\b(?!:\d)/g)) push(match, Number(match[1]), Number(match[2]));
  for (const match of text.matchAll(/(?<![:\d])\b([01]?\d|2[0-3])\s?h\s?([0-5]\d)\b(?!\s*min)/gi)) push(match, Number(match[1]), Number(match[2]));
  // Hour-only French times ("à 9h", "lundi 14 h") need an anchor word; a bare "1h" is a service duration.
  const hourOnly = /(?<=(?:^|[\s,])(?:a|à|@|vers|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)[\s,]+)([01]?\d|2[0-3])\s?h\b(?!\s?\d)/gi;
  for (const match of text.matchAll(hourOnly)) push(match, Number(match[1]), 0);

  found.sort((left, right) => left.index - right.index || (right.endIndex - right.index) - (left.endIndex - left.index));
  const result: ClockTime[] = [];
  for (const time of found) {
    const previous = result.at(-1);
    if (previous && time.index < previous.endIndex) continue;
    result.push(time);
  }
  return result;
}

function overlaps(start: number, end: number, spans: { index: number; endIndex: number }[]) {
  return spans.some((span) => start < span.endIndex && span.index < end);
}

function collectDurations(text: string, times: ClockTime[]): Duration[] {
  const found: Duration[] = [];
  const hours = /\b(\d{1,2})\s*(?:h|hr|hrs|hour|hours|heure|heures)(?![a-z])(?:\s*(?:and\s+|et\s+)?(\d{1,2})\s*(?:m|min|mins|minute|minutes)(?![a-z]))?/gi;
  for (const match of text.matchAll(hours)) {
    const index = match.index ?? 0;
    found.push({ minutes: Number(match[1]) * 60 + Number(match[2] ?? 0), index, endIndex: index + match[0].length });
  }
  for (const match of text.matchAll(/\b(\d{1,3})\s*(?:m|min|mins|minute|minutes)(?![a-z])/gi)) {
    const index = match.index ?? 0;
    const endIndex = index + match[0].length;
    if (overlaps(index, endIndex, found)) continue;
    found.push({ minutes: Number(match[1]), index, endIndex });
  }
  return found
    .filter((duration) => !overlaps(duration.index, duration.endIndex, times))
    .filter((duration) => duration.minutes >= 5 && duration.minutes <= 12 * 60)
    .sort((left, right) => left.index - right.index);
}

function rangeMinutes(text: string, start: ClockTime, end: ClockTime | undefined) {
  if (!end) return null;
  const between = text.slice(start.endIndex, end.index);
  if (!/^\s*(?:-|–|—|to|until|till|a|au|jusqu'a)\s*$/i.test(between)) return null;
  let endMinutes = end.hour * 60 + end.minute;
  const startMinutes = start.hour * 60 + start.minute;
  if (endMinutes <= startMinutes) endMinutes += 24 * 60;
  const elapsed = endMinutes - startMinutes;
  return elapsed >= 5 && elapsed <= 12 * 60 ? elapsed : null;
}

const MAX_RANGE_GAP_MINUTES = 30;

/**
 * Fresha lists each service of one visit as its own range ("1:00 PM - 2:00 PM", "2:00 PM - 2:35 PM").
 * Chains consecutive ranges after the start time and returns earliest start -> latest end.
 */
function appointmentSpan(text: string, times: ClockTime[], start: ClockTime, regionEnd: number) {
  const startMinutes = start.hour * 60 + start.minute;
  let spanEnd: number | null = null;
  let ranges = 0;
  const startIndex = times.indexOf(start);
  for (let index = startIndex; index < times.length - 1; index += 1) {
    const from = times[index];
    if (from.index >= regionEnd) break;
    const elapsed = rangeMinutes(text, from, times[index + 1]);
    if (elapsed === null) continue;
    let offset = from.hour * 60 + from.minute - startMinutes;
    if (offset < 0) offset += 24 * 60;
    if (offset > 12 * 60) continue;
    if (spanEnd !== null && offset > spanEnd + MAX_RANGE_GAP_MINUTES) break;
    if (spanEnd === null && offset !== 0) break;
    spanEnd = Math.max(spanEnd ?? 0, offset + elapsed);
    ranges += 1;
    index += 1;
  }
  return spanEnd !== null && spanEnd >= 5 && spanEnd <= 12 * 60 ? { minutes: spanEnd, ranges } : null;
}

/** Several same-day slots in one email describe the same visit; merge them into one earliest-start/latest-end slot. */
function mergeSameDaySlots(slots: Slot[]): Slot | undefined {
  const timed = slots.filter((slot) => slot.startIso);
  const first = timed[0] ?? slots[0];
  if (!first?.startIso) return first;
  const sameDay = timed.filter((slot) => slot.date.year === first.date.year && slot.date.month === first.date.month && slot.date.day === first.date.day);
  if (sameDay.length < 2) return first;
  const earliest = sameDay.reduce((best, slot) => (Date.parse(slot.startIso!) < Date.parse(best.startIso!) ? slot : best));
  const startMs = Date.parse(earliest.startIso!);
  const endMs = Math.max(...sameDay.map((slot) => Date.parse(slot.startIso!) + (slot.durationMinutes ?? 0) * 60_000));
  const total = Math.round((endMs - startMs) / 60_000);
  if (total < 5 || total > 12 * 60 || total <= (earliest.durationMinutes ?? 0)) return earliest;
  return { ...earliest, durationMinutes: total, durationSource: sameDay.some((slot) => slot.durationSource === "range") ? "range" : "explicit" };
}

function localDateTimeToIso(date: CalendarDate, time: ClockTime, timeZone: string): string | null {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return null;
  }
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
}

function buildSlots(text: string, language: Language, timeZone: string, now: Date) {
  const dates = collectDates(text, language, now, timeZone);
  const times = collectTimes(text);
  const durations = collectDurations(text, times);
  const slots: Slot[] = [];
  dates.forEach((date, dateIndex) => {
    const previousEnd = dates[dateIndex - 1]?.endIndex ?? 0;
    const regionEnd = Math.min(dates[dateIndex + 1]?.index ?? text.length, date.endIndex + 400);
    let start = times.find((time) => time.index >= date.endIndex && time.index < regionEnd) ?? null;
    if (!start) {
      start = [...times].reverse().find((time) => time.endIndex <= date.index && time.index >= Math.max(previousEnd, date.index - 80)) ?? null;
    }
    let durationMinutes: number | null = null;
    let durationSource: Slot["durationSource"] = "none";
    if (start) {
      const spanEnd = Math.min(dates[dateIndex + 1]?.index ?? text.length, date.endIndex + 2000);
      const span = appointmentSpan(text, times, start, spanEnd);
      if (span) {
        durationMinutes = span.minutes;
        durationSource = "range";
      }
    }
    if (durationMinutes === null) {
      const regionStart = Math.min(date.index, start?.index ?? date.index);
      const explicit = durations.find((duration) => duration.index >= regionStart && duration.index < regionEnd);
      if (explicit) {
        durationMinutes = explicit.minutes;
        durationSource = "explicit";
      }
    }
    let slotDate = date;
    let startIso = start ? localDateTimeToIso(date, start, timeZone) : null;
    if (start && startIso && date.weekday?.offsetDays === 0 && Date.parse(startIso) < now.getTime() - SAME_DAY_GRACE_MS) {
      const nextWeek = localCalendarDay(now, timeZone, 7);
      if (nextWeek) {
        slotDate = { ...date, ...nextWeek, weekday: { ...date.weekday, offsetDays: 7, rolledForwardWeek: true } };
        dates[dateIndex] = slotDate;
        startIso = localDateTimeToIso(slotDate, start, timeZone);
      }
    }
    slots.push({ date: slotDate, start, durationMinutes, durationSource, startIso });
  });
  return { slots, dates, times };
}

function defaultDurationMinutes() {
  const configured = Number(process.env.FRESHA_DEFAULT_DURATION_MINUTES);
  return Number.isInteger(configured) && configured >= 5 && configured <= 12 * 60 ? configured : 30;
}

function configuredTechnicians() {
  const configured = process.env.FRESHA_TECHNICIAN_NAMES?.split(",").map((name) => name.trim()).filter(Boolean);
  return configured?.length ? configured : DEFAULT_TECHNICIANS;
}

const DEFAULT_TECHNICIANS = ["Nana", "Jenny", "Melika", "Option 1", "Option 2"];

function technicianKey(name: string) {
  return normalizeForMatching(name).toLowerCase().split(/[\s\u00a0\-_]+/).filter(Boolean).join(" ");
}

/**
 * Returns the configured technician the parsed name equals exactly, or null.
 * Whole-name equality means "Option 12" or "Option 1a" never resolve to "Option 1".
 */
export function knownTechnician(name: string | null | undefined) {
  if (!name?.trim()) return null;
  const wanted = technicianKey(name);
  const matches = configuredTechnicians().filter((candidate) => technicianKey(candidate) === wanted);
  return matches.length === 1 ? matches[0] : null;
}

function technicianMentions(text: string) {
  const matches: { name: string; index: number; contextual: boolean; strength: 0 | 1 | 2 }[] = [];
  for (const name of configuredTechnicians()) {
    // Spaces in names like "Option 1" also match "OPTION  1", "Option-1", "Option\u00a01".
    const escaped = normalizeForMatching(name)
      .split(/[\s\-_]+/)
      .filter(Boolean)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\s\\u00a0\\-_]+");
    // Letters and digits on either side reject "Option 12" or "Option 1a" matching "Option 1".
    const matcher = new RegExp(`(^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`, "giu");
    for (const match of text.matchAll(matcher)) {
      const index = (match.index ?? 0) + match[1].length;
      const before = text.slice(Math.max(0, index - 40), index);
      // "Over 3 Weeks (Refill) with Option 2" is how Fresha names the technician on a service line.
      const serviceLine = /(?:\bwith|\bavec)\s*[:\-]?\s*$/i.test(before);
      const labeled = /(?:\bstaff|\bteam member|\bprofessional|\bprofessionnel(?:le)?|\bemploye(?:e)?|\bstylist|\btechnician|\bmembre de l'equipe|\bpar)\s*[:\-]?\s*$/i.test(before);
      const strength = serviceLine ? 2 : labeled ? 1 : 0;
      matches.push({ name, index, contextual: strength > 0, strength });
    }
  }
  return matches.sort((left, right) => left.index - right.index);
}

/** Mentions at the strongest evidence level present, so a bare name never outranks "with <name>". */
function strongestMentions(text: string) {
  const mentions = technicianMentions(text);
  const best = Math.max(-1, ...mentions.map((mention) => mention.strength));
  return mentions.filter((mention) => mention.strength === best);
}

function pickTechnician(text: string, fallback: string | null) {
  const mentions = technicianMentions(text);
  const contextual = strongestMentions(text).find((mention) => mention.contextual);
  if (contextual) return { technician: contextual.name, source: "context" as const };
  if (mentions[0]) return { technician: mentions[0].name, source: "mention" as const };
  return { technician: fallback, source: fallback ? "mention" as const : "none" as const };
}

function snapshotFromSlot(slot: Slot | undefined, text: string, fallbackTechnician: string | null): SnapshotResult {
  const technician = pickTechnician(text, fallbackTechnician);
  return {
    snapshot: {
      technician: technician.technician,
      startAt: slot?.startIso ?? null,
      durationMinutes: slot?.durationMinutes ?? null,
    },
    durationSource: slot?.durationSource ?? "none",
    technicianSource: technician.source,
    yearInferred: slot?.date.yearInferred ?? false,
  };
}

function snapshotFromText(text: string, language: Language, timeZone: string, now: Date, fallbackTechnician: string | null) {
  const { slots } = buildSlots(text, language, timeZone, now);
  return snapshotFromSlot(mergeSameDaySlots(slots), text, fallbackTechnician);
}

function labeledAppointmentSections(text: string) {
  const label = /\b(previous|original|old|new|updated|current|rescheduled|ancien(?:ne)?|precedent(?:e)?|initial(?:e)?|nouveau|nouvelle)\s+(?:appointment|booking|rendez-vous|reservation|date|heure|horaire)(?:\s+(?:details|time|date|et heure))?\s*[:\-]?/gi;
  const matches = [...text.matchAll(label)].map((match) => ({
    kind: /^(?:previous|original|old|ancien|ancienne|precedent|precedente|initial|initiale)$/i.test(match[1]) ? "old" as const : "new" as const,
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

function fromToSections(text: string, language: Language, now: Date) {
  const from = /\b(?:reschedul\w*|moved|changed|updated)\b[\s\S]{0,120}?\bfrom\b/i.exec(text);
  if (!from || from.index === undefined) return null;
  const fromIndex = from.index + from[0].length;
  const window = text.slice(fromIndex, fromIndex + 500);
  const candidates = [...window.matchAll(/\bto\b/gi)];
  if (!candidates.length) return null;
  const preferred = candidates.find((candidate) => {
    const after = window.slice((candidate.index ?? 0) + candidate[0].length, (candidate.index ?? 0) + 80);
    const firstDate = collectDates(after, language, now)[0];
    return Boolean(firstDate && firstDate.index <= 25) || /^\s*(?:mon|tue|wed|thu|fri|sat|sun)/i.test(after);
  }) ?? candidates[0];
  const toIndex = fromIndex + (preferred.index ?? 0);
  return { oldText: text.slice(fromIndex, toIndex), newText: text.slice(toIndex + preferred[0].length) };
}

const CANCEL_SUBJECT = /\b(?:cancel(?:led|ed|lation)|annul(?:e|ee|es|ation))\b/i;
const RESCHEDULE_SUBJECT = /\b(?:reschedul\w*|moved|changed|updated|modifi(?:e|ee|cation)|reprogramm\w*|deplace(?:e)?|report(?:e|ee))\b/i;
const CREATE_SUBJECT = /\b(?:new|booked|confirm\w*|nouveau|nouvelle|reserv\w*|scheduled)\b/i;
const CANCEL_BODY = /\b(?:appointment|booking|rendez-vous|reservation)\s+(?:has\s+been\s+|was\s+|is\s+|a\s+ete\s+)?(?:cancel(?:led|ed)|annule(?:e)?)\b|\bcancel(?:led|ed)\s+(?:an?|their|his|her|your|the)\s+(?:appointment|booking)\b|\ba\s+annule\s+(?:son|un|le|votre)\s+rendez-vous\b/i;
const RESCHEDULE_BODY = /\b(?:appointment|booking|rendez-vous|reservation)\s+(?:has\s+been\s+|was\s+|a\s+ete\s+)?(?:rescheduled|moved|changed|modifie(?:e)?|reprogramme(?:e)?|deplace(?:e)?)\b|\brescheduled\s+(?:an?|their|his|her|your|the)\s+(?:appointment|booking)\b|\bnew appointment time\b|\bnouvel(?:le)?\s+(?:heure|horaire|date)\b/i;

function cleanSubject(subject: string) {
  return subject.replace(/^\s*(?:(?:fwd?|tr|re|ref|transfert)\s*:\s*)+/i, "");
}

function eventTypeFor(subject: string, body: string): { type: FreshaEventType; source: FreshaParseDiagnostics["eventTypeSource"] } {
  const cleaned = cleanSubject(subject);
  if (cleaned) {
    if (CANCEL_SUBJECT.test(cleaned)) return { type: "BOOKING_CANCELLED", source: "subject" };
    if (RESCHEDULE_SUBJECT.test(cleaned)) return { type: "BOOKING_RESCHEDULED", source: "subject" };
    if (CREATE_SUBJECT.test(cleaned)) return { type: "BOOKING_CREATED", source: "subject" };
  }
  if (CANCEL_BODY.test(body)) return { type: "BOOKING_CANCELLED", source: "body" };
  if (RESCHEDULE_BODY.test(body)) return { type: "BOOKING_RESCHEDULED", source: "body" };
  return { type: "BOOKING_CREATED", source: "default" };
}

function extractReference(text: string) {
  const patterns = [
    /\b(?:booking|appointment|reservation|confirmation|order|rendez-vous)\s*(?:id|number|no\.?|nº|n°|ref(?:erence)?\.?|code|#|numero)\s*[:#-]?\s*#?\s*([A-Z0-9][A-Z0-9-]{4,39})\b/gi,
    /\b(?:ref(?:erence)?\.?|numero de reservation|booking ref)\s*[:#-]?\s*#?\s*([A-Z0-9][A-Z0-9-]{4,39})\b/gi,
    /(?:^|\s)#([A-Z0-9][A-Z0-9-]{4,39})\b/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1];
      if (/\d/.test(value) && !/^20\d{2}$/.test(value)) return value.toUpperCase();
    }
  }
  return null;
}

// Fresha's weekly performance digest ("100% decrease", "4154% increase") has times and prices but is not a booking.
export function isFreshaReportEmail(input: { subject?: string; text?: string; html?: string; raw?: string }) {
  const text = `${input.subject ?? ""}\n${input.text || input.html || input.raw || ""}`;
  const trendMentions = text.match(/\d+(?:[.,]\d+)?\s*%\s*(?:increase|decrease|hausse|baisse|augmentation|diminution)\b/gi) ?? [];
  return trendMentions.length >= 2;
}

export function parseFreshaEmail(
  input: { subject?: string; text?: string; html?: string; raw?: string; from?: string; calendar?: string },
  timeZone: string,
  now: Date = new Date(),
  options: { excludedEmails?: string[]; excludedPhones?: string[] } = {},
): ParsedFreshaEvent {
  const looksLikeHtml = (value: string) => /<(?:!doctype|html|body|table|div|td|br|p|span)\b[^>]*>/i.test(value);
  const asText = (value: string) => {
    const decoded = decodeLooseQuotedPrintable(value);
    return looksLikeHtml(decoded) ? textFromHtml(decoded) : decoded;
  };
  const plainText = input.text?.trim() ? asText(input.text.trim()) : "";
  const htmlText = input.html?.trim() ? textFromHtml(decodeLooseQuotedPrintable(input.html.trim())) : "";
  // Fresha's text/plain part can be a stub ("View in browser"); prefer the HTML when only it carries the appointment.
  const hasAppointment = (value: string) => /\d{1,2}[:h.]\d{2}|\d{1,2}\s*(?:am|pm)\b/i.test(value) && /\d{1,3}\s*(?:m|min|mins|minutes|h)\b|\$\s?\d|\d\s?\$/i.test(value);
  const useHtml = Boolean(htmlText) && (!plainText || (!hasAppointment(plainText) && hasAppointment(htmlText)));
  const bodySource: FreshaParseDiagnostics["bodySource"] = useHtml ? "html" : plainText ? "text" : input.raw?.trim() ? "raw" : "empty";
  const rawBody = (useHtml ? htmlText : plainText) || (input.raw?.trim() ? asText(input.raw.trim()) : "");
  const subject = normalizeForMatching(tidy(input.subject ?? ""));
  const forwarded = stripForwardedHeaders(normalizeForMatching(tidy(rawBody)));
  const greeted = stripGreetings(forwarded.text);
  const body = greeted.text;
  const combined = `${subject}\n${body}`;
  const language = detectLanguage(combined);
  const detectedEvent = eventTypeFor(subject, body);
  let eventType = detectedEvent.type;
  const eventTypeSource = detectedEvent.source;
  const reference = extractReference(combined);
  const { slots, dates, times } = buildSlots(body, language, timeZone, now);
  const slotsWithTime = slots.filter((slot) => slot.start);
  const firstTechnician = pickTechnician(body, null).technician;
  // Customer names keep their accents (e.g. "Hằng"), so details come from the un-normalized body.
  const senderEmail = input.from?.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
  const detailsBody = stripGreetings(stripForwardedHeaders(tidy(rawBody)).text).text;
  const detailsOptions = {
    subject: tidy(input.subject ?? ""),
    technicians: configuredTechnicians(),
    excludedEmails: [...(options.excludedEmails ?? []), ...(senderEmail ? [senderEmail] : [])],
    excludedPhones: options.excludedPhones,
  };
  const details = extractFreshaBookingDetails(detailsBody, detailsOptions);
  const calendar = parseFreshaCalendar(input.calendar?.trim() || extractInlineCalendar(input.text, input.raw), timeZone);
  const calendarText = calendar ? [calendar.summary, calendar.description].filter(Boolean).join("\n") : "";
  let calendarUsedForDetails = false;
  if (calendarText && (!details.customer.name || !details.customer.phone || !details.services.length)) {
    const fromCalendar = extractFreshaBookingDetails(calendarText, detailsOptions);
    calendarUsedForDetails = true;
    details.customer.name ??= fromCalendar.customer.name;
    details.customer.phone ??= fromCalendar.customer.phone;
    details.customer.email ??= fromCalendar.customer.email;
    if (!details.services.length) details.services = fromCalendar.services;
  }
  if (calendar?.cancelled) eventType = "BOOKING_CANCELLED";
  const menu = resolveMenuServices(details.services, calendarText ? `${detailsBody}\n${calendarText}` : detailsBody);
  details.services = menu.services;
  if (!details.services.length) {
    const group = extractFreshaServiceGroup(detailsBody) ?? (calendarText ? extractFreshaServiceGroup(calendarText) : null);
    if (group) details.services = [{ name: group, category: group, durationMinutes: null, priceCents: null, currency: null, groupOnly: true }];
  }

  const diagnostics: FreshaParseDiagnostics = {
    bodySource,
    bodyLength: body.length,
    language,
    eventTypeSource,
    forwardedHeaderLinesStripped: forwarded.stripped,
    greetingLinesStripped: greeted.stripped,
    dateCandidates: dates.length,
    timeCandidates: times.length,
    slotsWithTime: slotsWithTime.length,
    yearInferred: false,
    durationSource: "none",
    calendar: {
      found: Boolean(calendar),
      startAt: calendar?.startIso ?? null,
      durationMinutes: calendar?.durationMinutes ?? null,
      cancelled: calendar?.cancelled ?? false,
      usedForDetails: calendarUsedForDetails,
    },
    technicianSource: "none",
    relativeDate: dates.find((date) => date.relative)?.relative ?? null,
    weekdayDate: null,
    servicesDuration: null,
    sectionMode: "single",
    menuMatch: menu.diagnostics,
    missing: [],
  };
  const validServiceDurations = details.services
    .map((service) => service.durationMinutes)
    .filter((minutes): minutes is number => minutes !== null && minutes >= 5 && minutes <= 12 * 60);
  const servicesTotal = validServiceDurations.reduce((total, minutes) => total + minutes, 0);
  const servicesTotalValid = servicesTotal >= 5 && servicesTotal <= 12 * 60;
  // Every listed service carries its own duration ("Pedicure 30min", "Nail art 15min"), so the visit lasts their sum.
  const summable = details.services.length > 1 && validServiceDurations.length === details.services.length && servicesTotalValid;
  if (details.services.length) {
    diagnostics.servicesDuration = {
      services: details.services.length,
      withDuration: validServiceDurations.length,
      totalMinutes: servicesTotal,
      used: false,
    };
  }
  // DTSTART/DTEND are exact; they replace whatever time and duration the body text suggested.
  const applyCalendar = (snapshot: AppointmentSnapshot) => {
    if (!calendar) return;
    if (calendar.startIso) snapshot.startAt = calendar.startIso;
    if (calendar.durationMinutes) snapshot.durationMinutes = calendar.durationMinutes;
    if (!snapshot.technician && calendarText) snapshot.technician = pickTechnician(normalizeForMatching(tidy(calendarText)), null).technician;
  };
  const calendarDuration = Boolean(calendar?.startIso && calendar.durationMinutes);
  const finish = (appointment: AppointmentSnapshot, oldAppointment: AppointmentSnapshot, primary: SnapshotResult): ParsedFreshaEvent => {
    diagnostics.yearInferred = primary.yearInferred;
    diagnostics.durationSource = calendarDuration ? "ics" : primary.snapshot.durationMinutes === null ? "none" : primary.durationSource === "none" ? "inherited" : primary.durationSource;
    diagnostics.technicianSource = primary.technicianSource;
    const weekdayDate = dates.find((date) => date.weekday)?.weekday;
    if (weekdayDate) diagnostics.weekdayDate = { weekday: weekdayDate.name, offsetDays: weekdayDate.offsetDays, rolledForwardWeek: weekdayDate.rolledForwardWeek };
    // The visit lasts at least as long as all of its services together; a single range or "30min"
    // near the date is often only the first service line, so a larger per-service sum replaces it.
    if (
      !calendarDuration &&
      appointment.startAt &&
      (summable || (servicesTotalValid && validServiceDurations.length > 1)) &&
      (appointment.durationMinutes === null || appointment.durationMinutes < servicesTotal)
    ) {
      appointment.durationMinutes = servicesTotal;
      diagnostics.durationSource = "services";
    }
    if (appointment.startAt && !appointment.durationMinutes) {
      if (servicesTotalValid) {
        appointment.durationMinutes = servicesTotal;
        diagnostics.durationSource = "services";
      } else if (eventType === "BOOKING_CREATED") {
        // Reschedules keep the stored duration (handled by the route); only new bookings fall back to a default.
        const group = details.services.find((service) => service.groupOnly);
        const groupMinutes = group ? serviceGroupDurationMinutes(group.name) : null;
        appointment.durationMinutes = groupMinutes ?? defaultDurationMinutes();
        diagnostics.durationSource = groupMinutes ? "group" : "default";
      }
    }
    if (diagnostics.servicesDuration) diagnostics.servicesDuration.used = diagnostics.durationSource === "services";
    if (!appointment.technician) diagnostics.missing.push(`technician (expected one of: ${configuredTechnicians().join(", ")})`);
    if (!dates.length && !calendar?.startIso) diagnostics.missing.push("date");
    if (!times.length && !calendar?.startIso) diagnostics.missing.push("time");
    if (dates.length && times.length && !appointment.startAt) diagnostics.missing.push("start_at (date/time could not be combined or converted in the spa time zone)");
    if (!appointment.durationMinutes) diagnostics.missing.push("duration (no time range like 12:15 - 12:30, no explicit duration, no service durations, and no stored duration to inherit)");
    return {
      eventType,
      bookingReference: reference,
      appointment,
      oldAppointment,
      customer: details.customer,
      services: details.services,
      notes: details.notes,
      diagnostics,
      detailsDiagnostics: details.diagnostics,
    };
  };

  if (eventType === "BOOKING_RESCHEDULED") {
    const sections = labeledAppointmentSections(body);
    const transition = sections.oldText || sections.newText ? null : fromToSections(body, language, now);
    const oldText = sections.oldText ?? transition?.oldText ?? null;
    const newText = sections.newText ?? transition?.newText ?? null;
    let oldResult: SnapshotResult;
    let newResult: SnapshotResult;
    if (oldText || newText) {
      diagnostics.sectionMode = sections.oldText || sections.newText ? "labels" : "from_to";
      oldResult = oldText ? snapshotFromText(oldText, language, timeZone, now, firstTechnician) : snapshotFromSlot(undefined, "", null);
      newResult = newText ? snapshotFromText(newText, language, timeZone, now, firstTechnician) : snapshotFromSlot(undefined, "", null);
      if (!oldText) oldResult.snapshot.technician = null;
    } else if (slotsWithTime.length > 1) {
      diagnostics.sectionMode = "sequence";
      oldResult = snapshotFromSlot(slotsWithTime[0], body, null);
      newResult = snapshotFromSlot(slotsWithTime.at(-1), body, null);
      const mentions = strongestMentions(body);
      if (mentions.length > 1) {
        oldResult.snapshot.technician = mentions[0].name;
        newResult.snapshot.technician = mentions.at(-1)!.name;
      }
    } else {
      oldResult = snapshotFromSlot(undefined, "", null);
      oldResult.snapshot.technician = null;
      newResult = snapshotFromSlot(slotsWithTime[0] ?? slots[0], body, null);
    }
    const appointment = { ...newResult.snapshot };
    applyCalendar(appointment);
    appointment.durationMinutes ??= oldResult.snapshot.durationMinutes;
    if (newResult.snapshot.durationMinutes === null && appointment.durationMinutes !== null) newResult.durationSource = "none";
    return finish(appointment, { ...oldResult.snapshot }, { ...newResult, snapshot: appointment });
  }

  const primary = snapshotFromSlot(mergeSameDaySlots(slots), body, null);
  const appointment = { ...primary.snapshot };
  applyCalendar(appointment);
  return finish(
    appointment,
    eventType === "BOOKING_CANCELLED" ? { ...appointment } : { technician: null, startAt: null, durationMinutes: null },
    primary,
  );
}
