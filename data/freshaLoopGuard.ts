import type { FreshaEventType } from "@/data/freshaEmailParser";

export const FRESHA_SYNC_MARKER = "[Fresha Sync]";
export const FRESHA_BLOCKED_LABEL = "Fresha Blocked";

const TORONTO_TIME = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "2-digit", minute: "2-digit", hour12: false });

function formatFreshaWindow(startAt?: string | null, durationMinutes?: number | null) {
  const startMs = startAt ? Date.parse(startAt) : NaN;
  if (!Number.isFinite(startMs) || !durationMinutes || durationMinutes <= 0) return "";
  const end = new Date(startMs + durationMinutes * 60_000);
  return `${TORONTO_TIME.format(new Date(startMs))}–${TORONTO_TIME.format(end)} (${durationMinutes} phút)`;
}

export function buildFreshaSyncMarker(input: {
  eventType: FreshaEventType;
  bookingReference: string | null;
  eventKey: string;
}) {
  const reference = input.bookingReference ? ` ref=${input.bookingReference.replace(/[^A-Z0-9_-]/gi, "").slice(0, 40)}` : "";
  const id = input.eventKey.replace(/[^A-Z0-9:_-]/gi, "").slice(0, 48);
  return `${FRESHA_SYNC_MARKER} source=email event=${input.eventType}${reference} event_id=${id}`;
}

/**
 * Human-readable note for the counter on line 1, machine marker (ref=/event_id=) on line 2
 * so isFreshaSyncMarker keeps recognising the block for dedupe, cancellation and loop guards.
 */
export function buildFreshaSellerNote(input: {
  eventType: FreshaEventType;
  bookingReference: string | null;
  eventKey: string;
  serviceNames: string[];
  fallbackCustomerName?: string | null;
  technician?: string | null;
  startAt?: string | null;
  durationMinutes?: number | null;
}) {
  const reference = input.bookingReference?.replace(/[^A-Z0-9_-]/gi, "").slice(0, 40) || "N/A";
  const services = input.serviceNames.map((name) => name.replace(/[\r\n|]+/g, " ").trim()).filter(Boolean).join(", ").slice(0, 200) || "Không rõ";
  const technician = input.technician ? ` | Thợ: ${input.technician.replace(/[\r\n|]+/g, " ").slice(0, 30)}` : "";
  const window = formatFreshaWindow(input.startAt, input.durationMinutes);
  const summary = `${FRESHA_BLOCKED_LABEL} ${FRESHA_SYNC_MARKER} Ref: ${reference}${technician}${window ? ` | ${window}` : ""} | Dịch vụ: ${services} | Nguồn: Fresha (Thanh toán tại quầy)`;
  const guest = input.fallbackCustomerName ? ` | Khách: ${input.fallbackCustomerName.replace(/[\r\n|]+/g, " ").slice(0, 60)}` : "";
  const marker = buildFreshaSyncMarker(input).slice(FRESHA_SYNC_MARKER.length + 1);
  return `${summary.slice(0, 380)}${guest}\n${marker}`.slice(0, 500);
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
