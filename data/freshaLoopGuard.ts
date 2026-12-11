import type { FreshaEventType } from "@/data/freshaEmailParser";

export const FRESHA_SYNC_MARKER = "[Fresha Sync]";

export function buildFreshaSyncMarker(input: {
  eventType: FreshaEventType;
  bookingReference: string | null;
  eventKey: string;
}) {
  const reference = input.bookingReference ? ` ref=${input.bookingReference.replace(/[^A-Z0-9_-]/gi, "").slice(0, 40)}` : "";
  const id = input.eventKey.replace(/[^A-Z0-9:_-]/gi, "").slice(0, 48);
  return `${FRESHA_SYNC_MARKER} source=email event=${input.eventType}${reference} event_id=${id}`;
}

export function isFreshaSyncMarker(value: unknown, bookingReference?: string | null, eventKey?: string) {
  if (typeof value !== "string" || !value.includes(FRESHA_SYNC_MARKER)) return false;
  if (bookingReference) {
    const expected = bookingReference.trim().toLowerCase();
    const marked = value.match(/\bref=([A-Z0-9_-]{1,40})\b/i)?.[1]
      ?? value.match(/\[Fresha Sync\][^\n]{0,100}[·|:]\s*([A-Z0-9-]{5,40})\b/i)?.[1];
    return !marked || marked.toLowerCase() === expected;
  }
  if (eventKey) {
    const expected = eventKey.replace(/[^A-Z0-9:_-]/gi, "").slice(0, 48).toLowerCase();
    const marked = value.match(/\bevent_id=([A-Z0-9:_-]{1,48})\b/i)?.[1]?.toLowerCase();
    return Boolean(marked && marked === expected);
  }
  return true;
}

export function containsFreshaSyncMarker(...values: (string | undefined)[]) {
  return values.some((value) => typeof value === "string" && value.includes(FRESHA_SYNC_MARKER));
}
