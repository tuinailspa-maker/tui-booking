/**
 * Reads the first VEVENT of a Fresha calendar invite (.ics / text/calendar part).
 * DTSTART/DTEND are exact, so they win over times scraped from the email body.
 */

export type FreshaCalendarEvent = {
  startIso: string | null;
  endIso: string | null;
  durationMinutes: number | null;
  summary: string | null;
  description: string | null;
  location: string | null;
  cancelled: boolean;
};

type IcsProperty = { params: Record<string, string>; value: string };

export function looksLikeCalendar(value: string | null | undefined) {
  return Boolean(value && /BEGIN:VCALENDAR[\s\S]*BEGIN:VEVENT/i.test(value));
}

/** A Gmail forward can paste the invite into the body; pull out the VCALENDAR block when present. */
export function extractInlineCalendar(...values: (string | null | undefined)[]) {
  for (const value of values) {
    const block = value?.match(/BEGIN:VCALENDAR[\s\S]*?END:VCALENDAR/i)?.[0];
    if (block && looksLikeCalendar(block)) return block;
  }
  return "";
}

function unescapeText(value: string) {
  return value.replace(/\\([\\;,nN])/g, (_match, char: string) => (char === "n" || char === "N" ? "\n" : char)).trim();
}

function readProperties(block: string) {
  const properties = new Map<string, IcsProperty>();
  for (const line of block.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    const colon = line.search(/:(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    if (colon <= 0) continue;
    const [name, ...paramParts] = line.slice(0, colon).split(";");
    const key = name.trim().toUpperCase();
    if (properties.has(key)) continue;
    const params: Record<string, string> = {};
    for (const part of paramParts) {
      const [paramName, paramValue = ""] = part.split("=");
      params[paramName.trim().toUpperCase()] = paramValue.replace(/^"|"$/g, "").trim();
    }
    properties.set(key, { params, value: line.slice(colon + 1) });
  }
  return properties;
}

function zoneOffsetMs(utcMs: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(utcMs))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - utcMs;
}

/** Converts a wall-clock time in `timeZone` to UTC, re-checking the offset across DST changes. */
function wallClockToUtcMs(fields: number[], timeZone: string) {
  const [year, month, day, hour, minute, second] = fields;
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = asUtc - zoneOffsetMs(asUtc, timeZone);
  guess = asUtc - zoneOffsetMs(guess, timeZone);
  return guess;
}

function validTimeZone(value: string | undefined) {
  if (!value) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return null;
  }
}

function parseDateTime(property: IcsProperty | undefined, fallbackZone: string) {
  if (!property || property.params.VALUE === "DATE") return null;
  const match = property.value.trim().match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i);
  if (!match) return null;
  const fields = match.slice(1, 7).map((part) => Number(part ?? 0));
  const ms = match[7] ? Date.UTC(fields[0], fields[1] - 1, fields[2], fields[3], fields[4], fields[5]) : wallClockToUtcMs(fields, validTimeZone(property.params.TZID) ?? fallbackZone);
  return Number.isFinite(ms) ? ms : null;
}

function parseDuration(value: string | undefined) {
  const match = value?.trim().match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!match) return null;
  const [weeks, days, hours, minutes] = match.slice(1, 5).map((part) => Number(part ?? 0));
  const total = ((weeks * 7 + days) * 24 + hours) * 60 + minutes;
  return total > 0 ? total : null;
}

export function parseFreshaCalendar(source: string | null | undefined, timeZone: string): FreshaCalendarEvent | null {
  if (!looksLikeCalendar(source)) return null;
  const event = source!.match(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/i)?.[1];
  if (!event) return null;
  const properties = readProperties(event);
  const calendar = readProperties(source!.split(/BEGIN:VEVENT/i)[0]);
  const startMs = parseDateTime(properties.get("DTSTART"), timeZone);
  let endMs = parseDateTime(properties.get("DTEND"), timeZone);
  const explicitDuration = parseDuration(properties.get("DURATION")?.value);
  if (endMs === null && startMs !== null && explicitDuration) endMs = startMs + explicitDuration * 60_000;
  const spanMinutes = startMs !== null && endMs !== null ? Math.round((endMs - startMs) / 60_000) : null;
  const durationMinutes = spanMinutes !== null && spanMinutes >= 5 && spanMinutes <= 12 * 60 ? spanMinutes : null;
  const text = (key: string) => {
    const value = properties.get(key)?.value;
    return value ? unescapeText(value) || null : null;
  };
  return {
    startIso: startMs !== null ? new Date(startMs).toISOString() : null,
    endIso: endMs !== null ? new Date(endMs).toISOString() : null,
    durationMinutes,
    summary: text("SUMMARY"),
    description: text("DESCRIPTION"),
    location: text("LOCATION"),
    cancelled: /CANCEL/i.test(calendar.get("METHOD")?.value ?? "") || /CANCELLED/i.test(properties.get("STATUS")?.value ?? ""),
  };
}
