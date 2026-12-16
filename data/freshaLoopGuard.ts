import type { FreshaEventType } from "@/data/freshaEmailParser";

export const FRESHA_SYNC_MARKER = "[Fresha Sync]";
export const FRESHA_BLOCKED_LABEL = "Fresha Blocked";

export function buildFreshaSyncMarker(input: {
  eventType: FreshaEventType;
  bookingReference: string | null;
  eventKey: string;
}) {
  const reference = input.bookingReference ? ` ref=${input.bookingReference.replace(/[^A-Z0-9_-]/gi, "").slice(0, 40)}` : "";
  const id = input.eventKey.replace(/[^A-Z0-9:_-]/gi, "").slice(0, 48);
  return `${FRESHA_SYNC_MARKER} source=email event=${input.eventType}${reference} event_id=${id}`;
}

const cleanNotePart = (value: string | null | undefined, max: number) => value?.replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || "";

/**
 * Reads client name, phone, services, price and minutes from line 1 of a Fresha seller note. Accepts the current
 * "[Fresha Sync] Khách: … | SĐT: … | Ref: …" layout and the older "Fresha Blocked | Khách: … | Tel: …" one.
 */
export function freshaClientFromSellerNote(value: string | null | undefined) {
  const line = value?.split("\n")[0] ?? "";
  if (!line.startsWith(FRESHA_BLOCKED_LABEL) && !line.startsWith(FRESHA_SYNC_MARKER)) return null;
  const field = (...labels: string[]) => {
    for (const label of labels) {
      const found = line.match(new RegExp(`(?:\\||\\[Fresha Sync\\])\\s*${label}:\\s*([^|]+?)\\s*(?=\\||\\[Fresha Sync\\]|$)`))?.[1]?.trim();
      if (found) return found !== "Chưa rõ" ? found : null;
    }
    return null;
  };
  return {
    name: field("Khách"),
    phone: field("SĐT", "Tel"),
    services: field("Dịch vụ"),
    price: field("Giá"),
    duration: field("Thời lượng"),
    reference: field("Ref"),
  };
}

/** Reads the client note back out of a line-1 "[FRESHA] … | Note: …" seller note. */
export function freshaNoteFromSellerNote(value: string | null | undefined) {
  const note = value?.split("\n")[0].match(/^\[FRESHA\].*\|\s*Note:\s*(.*)$/)?.[1]?.trim();
  return note && note !== "None" ? note : null;
}

function formatNotePrice(priceCents: number | null | undefined, currency: string | null | undefined) {
  if (!Number.isFinite(priceCents)) return "Chưa rõ";
  const amount = (priceCents! / 100).toFixed(2);
  return currency && currency !== "CAD" ? `${amount} ${currency}` : `$${amount}`;
}

/**
 * Line 1 is what staff read on the Square Blocked Time:
 *   [Fresha Sync] Khách: {name} | SĐT: {phone} | Dịch vụ: {services} | Giá: {price} | Thời lượng: {minutes}p | Ref: {bookingId}
 * Line 2 is the machine marker (ref=/event_id=) that dedupe, cancellation and the loop guards match on.
 */
export function buildFreshaSellerNote(input: {
  eventType: FreshaEventType;
  bookingReference: string | null;
  eventKey: string;
  serviceNames: string[];
  customerName?: string | null;
  customerPhone?: string | null;
  priceCents?: number | null;
  currency?: string | null;
  durationMinutes?: number | null;
  guestLabel?: string | null;
}) {
  const baseName = cleanNotePart(input.customerName, 60) || "Chưa rõ";
  const name = input.guestLabel ? `${baseName} (${cleanNotePart(input.guestLabel, 12)})` : baseName;
  const phone = cleanNotePart(input.customerPhone, 25) || "Chưa rõ";
  const services = input.serviceNames.map((service) => cleanNotePart(service, 80)).filter(Boolean).join(", ").slice(0, 200) || "Chưa rõ";
  const price = formatNotePrice(input.priceCents, input.currency);
  const minutes = Number.isFinite(input.durationMinutes) && input.durationMinutes! > 0 ? `${Math.round(input.durationMinutes!)}p` : "Chưa rõ";
  const reference = cleanNotePart(input.bookingReference, 40) || "Chưa rõ";
  const summary = `${FRESHA_SYNC_MARKER} Khách: ${name} | SĐT: ${phone} | Dịch vụ: ${services} | Giá: ${price} | Thời lượng: ${minutes} | Ref: ${reference}`;
  return `${summary}\n${buildFreshaSyncMarker(input)}`.slice(0, 1000);
}

export function isFreshaSyncMarker(value: unknown, bookingReference?: string | null, eventKey?: string) {
  if (typeof value !== "string" || !value.includes(FRESHA_SYNC_MARKER)) return false;
  if (bookingReference) {
    const expected = bookingReference.trim().toLowerCase();
    const marked = value.match(/\bref=([A-Z0-9_-]{1,40})\b/i)?.[1]
      ?? value.match(/\[Fresha Sync\][^\n]{0,100}[·|:]\s*([A-Z0-9-]{5,40})\b/i)?.[1];
    if (!marked) return true;
    const actual = marked.toLowerCase();
    // A reference without a guest suffix (e.g. a whole-booking cancellation) owns every "-G<n>" guest block.
    return actual === expected || (!/-g\d{1,2}$/.test(expected) && new RegExp(`^${expected.replace(/[^a-z0-9_-]/g, "")}-g\\d{1,2}$`).test(actual));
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
