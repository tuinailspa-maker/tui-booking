export type FreshaEventType = "BOOKING_CREATED" | "BOOKING_RESCHEDULED" | "BOOKING_CANCELLED";

export type AppointmentSnapshot = {
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
};

export type ParsedFreshaEvent = {
  eventType: FreshaEventType;
  bookingReference: string | null;
  appointment: AppointmentSnapshot;
  oldAppointment: AppointmentSnapshot;
};

type CalendarDate = { year: number; month: number; day: number; index: number; endIndex: number };
type ClockTime = { hour: number; minute: number; index: number; endIndex: number };
type Duration = { minutes: number; index: number };

const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function textFromHtml(html: string) {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|tr|li|h[1-6])\s*>/gi, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function collectDates(text: string): CalendarDate[] {
  const dates: CalendarDate[] = [];
  const patterns = [
    { regex: /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, convert: (m: RegExpExecArray) => ({ year: Number(m[1]), month: Number(m[2]) - 1, day: Number(m[3]) }) },
    { regex: /\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/g, convert: (m: RegExpExecArray) => ({ year: Number(m[3]), month: Number(m[1]) - 1, day: Number(m[2]) }) },
    { regex: /\b([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?[,]?\s+(20\d{2})\b/gi, convert: (m: RegExpExecArray) => ({ year: Number(m[3]), month: MONTHS[m[1].toLowerCase()], day: Number(m[2]) }) },
    { regex: /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)[,]?\s+(20\d{2})\b/gi, convert: (m: RegExpExecArray) => ({ year: Number(m[3]), month: MONTHS[m[2].toLowerCase()], day: Number(m[1]) }) },
  ];

  for (const { regex, convert } of patterns) {
    for (const match of text.matchAll(regex)) {
      const values = convert(match as RegExpExecArray);
      if (!Number.isInteger(values.month) || values.month < 0 || values.month > 11) continue;
      const date = new Date(Date.UTC(values.year, values.month, values.day));
      if (date.getUTCFullYear() !== values.year || date.getUTCMonth() !== values.month || date.getUTCDate() !== values.day) continue;
      dates.push({ ...values, index: match.index ?? 0, endIndex: (match.index ?? 0) + match[0].length });
    }
  }

  return dates.sort((left, right) => left.index - right.index).filter((date, index, all) => index === 0 || date.index !== all[index - 1].index);
}

function collectTimes(text: string): ClockTime[] {
  const result: ClockTime[] = [];
  const pattern = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b|\b([01]?\d|2[0-3]):([0-5]\d)\b/gi;
  for (const match of text.matchAll(pattern)) {
    const groups = match as RegExpExecArray;
    const hasMeridiem = Boolean(groups[3]);
    let hour = Number(hasMeridiem ? groups[1] : groups[4]);
    const minute = Number(hasMeridiem ? groups[2] ?? 0 : groups[5]);
    if (hasMeridiem) {
      if (hour < 1 || hour > 12 || minute > 59) continue;
      const meridiem = groups[3].toLowerCase().replace(/\./g, "");
      if (meridiem === "pm" && hour !== 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;
    }
    result.push({ hour, minute, index: groups.index ?? 0, endIndex: (groups.index ?? 0) + groups[0].length });
  }
  return result;
}

function collectDurations(text: string): Duration[] {
  const result: Duration[] = [];
  const hours = /\b(\d+)\s*(?:h|hr|hrs|hour|hours)(?:\s*(\d+)\s*(?:m|min|mins|minute|minutes))?\b/gi;
  for (const match of text.matchAll(hours)) {
    const groups = match as RegExpExecArray;
    result.push({ minutes: Number(groups[1]) * 60 + Number(groups[2] ?? 0), index: groups.index ?? 0 });
  }
  const minutes = /\b(\d+)\s*(?:m|min|mins|minute|minutes)\b/gi;
  for (const match of text.matchAll(minutes)) {
    const groups = match as RegExpExecArray;
    if (result.some((duration) => duration.index === groups.index)) continue;
    result.push({ minutes: Number(groups[1]), index: groups.index ?? 0 });
  }
  return result.sort((left, right) => left.index - right.index).filter((duration) => duration.minutes >= 15 && duration.minutes <= 12 * 60);
}

function localDateTimeToIso(date: CalendarDate, time: ClockTime, timeZone: string): string | null {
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

function technicianMentions(text: string) {
  const matches: { name: string; index: number }[] = [];
  for (const name of configuredTechnicians()) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matcher = new RegExp(`(^|[^\\p{L}])(${escaped})(?=$|[^\\p{L}])`, "giu");
    for (const match of text.matchAll(matcher)) matches.push({ name, index: (match.index ?? 0) + match[1].length });
  }
  return matches.sort((left, right) => left.index - right.index);
}

function snapshotFromText(text: string, timeZone: string, fallbackTechnician: string | null = null, inferDurationFromRange = true): AppointmentSnapshot {
  const date = collectDates(text)[0];
  const times = collectTimes(text);
  const durations = collectDurations(text);
  let durationMinutes = durations[0]?.minutes ?? null;
  if (inferDurationFromRange && durationMinutes === null && times.length > 1) {
    let end = times[1].hour * 60 + times[1].minute;
    const start = times[0].hour * 60 + times[0].minute;
    if (end <= start) end += 24 * 60;
    const elapsed = end - start;
    if (elapsed >= 15 && elapsed <= 12 * 60) durationMinutes = elapsed;
  }
  const mentions = technicianMentions(text);
  return {
    technician: mentions[0]?.name ?? fallbackTechnician,
    startAt: date && times[0] ? localDateTimeToIso(date, times[0], timeZone) : null,
    durationMinutes,
  };
}

function labeledAppointmentSections(text: string) {
  const label = /\b(previous|original|old|new|updated|current|rescheduled)\s+(?:appointment|booking)(?:\s+(?:details|time|date))?\s*[:\-]?/gi;
  const matches = [...text.matchAll(label)].map((match) => ({
    kind: /^(?:previous|original|old)$/i.test(match[1]) ? "old" as const : "new" as const,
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
  const to = /\bto\b/i.exec(text.slice(fromIndex, fromIndex + 500));
  if (!to || to.index === undefined) return null;
  const toIndex = fromIndex + to.index;
  return { oldText: text.slice(fromIndex, toIndex), newText: text.slice(toIndex + to[0].length) };
}

function eventTypeFor(text: string): FreshaEventType {
  if (/\b(?:appointment|booking)\s+(?:was\s+)?cancelled\b|\b(?:appointment|booking)\s+canceled\b|\bhas been cancel(?:led|ed)\b|\b(?:appointment|booking)\s+cancell?ation\b|\bcancellation (?:confirmed|confirmation|notice|of)\b/i.test(text)) return "BOOKING_CANCELLED";
  if (/\breschedul\w*\b|\b(?:appointment|booking)\s+(?:was\s+)?moved\b|\bmoved (?:the )?(?:appointment|booking)\b|\b(?:appointment|booking)\s+(?:was\s+)?changed\b|\bnew appointment time\b/i.test(text)) return "BOOKING_RESCHEDULED";
  return "BOOKING_CREATED";
}

function extractReference(text: string) {
  const match = text.match(/\b(?:(?:fresha|booking|appointment|reservation|confirmation)\s*)?(?:id|number|no\.?|reference|ref\.?|#)\s*[:#-]?\s*([A-Z0-9-]{5,40})\b/i);
  return match?.[1]?.toUpperCase() ?? null;
}

export function parseFreshaEmail(input: { subject?: string; text?: string; html?: string; raw?: string }, timeZone: string): ParsedFreshaEvent {
  const body = input.text?.trim() || (input.html ? textFromHtml(input.html) : "") || input.raw?.trim() || "";
  const combined = `${input.subject ?? ""}\n${body}`;
  const normalized = combined.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const eventType = eventTypeFor(normalized);
  const mentions = technicianMentions(normalized);
  const fallbackTech = mentions.at(-1)?.name ?? null;
  const reference = extractReference(normalized);
  const sections = labeledAppointmentSections(normalized);
  const transition = eventType === "BOOKING_RESCHEDULED" ? fromToSections(normalized) : null;
  const oldText = sections.oldText ?? transition?.oldText ?? null;
  const newText = sections.newText ?? transition?.newText ?? null;

  if (eventType === "BOOKING_RESCHEDULED") {
    const emptySnapshot = (): AppointmentSnapshot => ({ technician: null, startAt: null, durationMinutes: null });
    const oldAppointment = oldText ? snapshotFromText(oldText, timeZone, mentions[0]?.name ?? null) : emptySnapshot();
    const appointment = newText
      ? snapshotFromText(newText, timeZone, fallbackTech)
      : sections.oldText
        ? emptySnapshot()
        : snapshotFromText(normalized, timeZone, fallbackTech, false);
    const dates = collectDates(normalized);
    const times = collectTimes(normalized);
    const durations = collectDurations(normalized);
    if (!newText && !sections.oldText && !transition) {
      if (dates.length > 1 && times.length > 1) {
        oldAppointment.startAt = localDateTimeToIso(dates[0], times[0], timeZone);
        appointment.startAt = localDateTimeToIso(dates.at(-1)!, times.at(-1)!, timeZone);
      } else if (dates.length === 1 && times.length > 1) {
        oldAppointment.startAt = localDateTimeToIso(dates[0], times[0], timeZone);
        appointment.startAt = localDateTimeToIso(dates[0], times.at(-1)!, timeZone);
      }
      if (durations.length > 1) {
        oldAppointment.durationMinutes = durations[0].minutes;
        appointment.durationMinutes = durations.at(-1)!.minutes;
      } else if (durations.length === 1) {
        appointment.durationMinutes = durations[0].minutes;
      }
      if (mentions.length > 1) {
        oldAppointment.technician = mentions[0].name;
        appointment.technician = mentions.at(-1)!.name;
      }
    }
    appointment.durationMinutes ??= oldAppointment.durationMinutes;
    return { eventType, bookingReference: reference, appointment, oldAppointment };
  }

  const appointment = snapshotFromText(normalized, timeZone, mentions[0]?.name ?? null);
  return {
    eventType,
    bookingReference: reference,
    appointment,
    oldAppointment: eventType === "BOOKING_CANCELLED" ? appointment : { technician: null, startAt: null, durationMinutes: null },
  };
}
