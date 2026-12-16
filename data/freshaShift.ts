const SHIFT_TIME_ZONE = "America/Toronto";
const AFTERNOON_START_MINUTES = 12 * 60;
const AFTERNOON_END_MINUTES = 18 * 60;

/** Square columns that share Jenny's Fresha calendar: mornings stay on Jenny, afternoons go to Option 2. */
export const JENNY_SHIFT_COLUMNS = ["Jenny", "Option 2"] as const;

function torontoMinutesOfDay(startAt: string): number | null {
  const ms = Date.parse(startAt);
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: SHIFT_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  return Number.isFinite(hour) && Number.isFinite(minute) ? hour * 60 + minute : null;
}

/**
 * Fresha keeps a single "Jenny" calendar; on Square, appointments starting 12:00–18:00 Toronto time
 * belong to the "Option 2" column. Every other technician and time is returned unchanged.
 */
export function squareShiftTechnician(technician: string | null, startAt: string | null): string | null {
  if (technician !== "Jenny" || !startAt) return technician;
  const minutes = torontoMinutesOfDay(startAt);
  if (minutes === null) return technician;
  return minutes >= AFTERNOON_START_MINUTES && minutes <= AFTERNOON_END_MINUTES ? "Option 2" : "Jenny";
}

export function isJennyShiftColumn(technician: string | null | undefined): boolean {
  return (JENNY_SHIFT_COLUMNS as readonly string[]).includes(technician ?? "");
}
