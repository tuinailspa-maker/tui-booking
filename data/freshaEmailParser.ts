export type ParsedFreshaBooking = {
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
  bookingReference: string | null;
};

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

function extractDate(text: string): { year: number; month: number; day: number } | null {
  const iso = text.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]) - 1, day: Number(iso[3]) };

  const numeric = text.match(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/);
  if (numeric) return { year: Number(numeric[3]), month: Number(numeric[1]) - 1, day: Number(numeric[2]) };

  const monthFirst = text.match(/\b([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?[,]?\s+(20\d{2})\b/i);
  const dayFirst = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)[,]?\s+(20\d{2})\b/i);
  const match = monthFirst ?? dayFirst;
  if (!match) return null;
  const monthWord = monthFirst ? match[1] : match[2];
  const month = MONTHS[monthWord.toLowerCase()];
  if (month === undefined) return null;
  return { year: Number(monthFirst ? match[3] : match[3]), month, day: Number(monthFirst ? match[2] : match[1]) };
}

type ClockTime = { hour: number; minute: number; endIndex: number };

function extractTimes(text: string): ClockTime[] {
  const result: ClockTime[] = [];
  const pattern = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b|\b([01]?\d|2[0-3]):([0-5]\d)\b/gi;
  for (const match of text.matchAll(pattern)) {
    const hasMeridiem = Boolean(match[3]);
    let hour = Number(hasMeridiem ? match[1] : match[4]);
    const minute = Number(hasMeridiem ? match[2] ?? 0 : match[5]);
    if (minute > 59) continue;
    if (hasMeridiem) {
      if (hour < 1 || hour > 12) continue;
      const meridiem = match[3].toLowerCase().replace(/\./g, "");
      if (meridiem === "pm" && hour !== 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;
    }
    result.push({ hour, minute, endIndex: (match.index ?? 0) + match[0].length });
  }
  return result;
}

function localDateTimeToIso(date: { year: number; month: number; day: number }, time: ClockTime, timeZone: string): string | null {
  const target = { year: date.year, month: date.month + 1, day: date.day, hour: time.hour, minute: time.minute };
  const validDate = new Date(Date.UTC(target.year, target.month - 1, target.day));
  if (validDate.getUTCFullYear() !== target.year || validDate.getUTCMonth() + 1 !== target.month || validDate.getUTCDate() !== target.day) return null;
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
    let candidate = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute);
    for (let index = 0; index < 4; index += 1) {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(candidate)).map((part) => [part.type, Number(part.value)]));
      const observed = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
      const requested = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute);
      candidate += requested - observed;
    }
    const verified = Object.fromEntries(formatter.formatToParts(new Date(candidate)).map((part) => [part.type, Number(part.value)]));
    if (verified.year !== target.year || verified.month !== target.month || verified.day !== target.day || verified.hour !== target.hour || verified.minute !== target.minute) return null;
    return new Date(candidate).toISOString();
  } catch {
    return null;
  }
}

function extractDuration(text: string, times: ClockTime[]) {
  const durationMatch = text.match(/\b(\d+)\s*(?:h|hr|hrs|hour|hours)(?:\s*(\d+)\s*(?:m|min|mins|minute|minutes))?\b/i)
    ?? text.match(/\b(\d+)\s*(?:m|min|mins|minute|minutes)\b/i);
  let minutes: number | null = null;
  if (durationMatch) {
    if (durationMatch[2] !== undefined) minutes = Number(durationMatch[1]) * 60 + Number(durationMatch[2]);
    else if (/h|hr|hour/i.test(durationMatch[0])) minutes = Number(durationMatch[1]) * 60;
    else minutes = Number(durationMatch[1]);
  } else if (times.length > 1) {
    const start = times[0].hour * 60 + times[0].minute;
    let end = times[1].hour * 60 + times[1].minute;
    if (end <= start) end += 24 * 60;
    minutes = end - start;
  }
  return minutes !== null && minutes >= 15 && minutes <= 12 * 60 ? minutes : null;
}

export function parseFreshaEmail(input: { subject?: string; text?: string; html?: string }, timeZone: string): ParsedFreshaBooking {
  const body = input.text?.trim() || (input.html ? textFromHtml(input.html) : "");
  const combined = `${input.subject ?? ""}\n${body}`;
  const normalized = combined.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const configuredNames = process.env.FRESHA_TECHNICIAN_NAMES?.split(",").map((name) => name.trim()).filter(Boolean);
  const staffNames = configuredNames?.length ? configuredNames : ["Nana", "Jenny", "Melika"];
  const technician = staffNames.find((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}])${escaped}([^\\p{L}]|$)`, "iu").test(normalized);
  }) ?? null;

  const date = extractDate(normalized);
  const times = extractTimes(normalized);
  const startAt = date && times.length ? localDateTimeToIso(date, times[0], timeZone) : null;
  const durationMinutes = extractDuration(normalized, times);
  const referenceMatch = normalized.match(/\b(?:(?:booking|appointment|reservation|confirmation)\s*)?(?:id|number|no\.?|reference|#)\s*[:#-]?\s*([A-Z0-9-]{5,40})\b/i);

  return { technician, startAt, durationMinutes, bookingReference: referenceMatch?.[1]?.toUpperCase() ?? null };
}
