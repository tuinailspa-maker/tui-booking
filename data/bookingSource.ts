export type BookingSource = "fresha" | "direct";

const FRESHA_TAG = /\[FRESHA\]|Fresha Blocked|\[Fresha Sync\]/i;

/** True when any Square note / reference carries `[FRESHA]`, `Fresha Blocked` or `[Fresha Sync]` (case-insensitive). */
export function hasFreshaTag(...values: Array<string | null | undefined>) {
  return values.some((value) => typeof value === "string" && FRESHA_TAG.test(value));
}

export function sourceFromNotes(...values: Array<string | null | undefined>): BookingSource {
  return hasFreshaTag(...values) ? "fresha" : "direct";
}

export function normalizeSource(value: unknown): BookingSource {
  return value === "fresha" ? "fresha" : "direct";
}

export function sourceLabel(source: BookingSource | null | undefined) {
  return source === "fresha" ? "Fresha" : "Direct / Salon";
}
