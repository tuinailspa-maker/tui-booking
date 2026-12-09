import {
  checkInTimestamps,
  customerName,
  notifyOwnerSms,
  recordCheckIn,
  square,
  squareCustomer,
  telegram,
  torontoTime,
  type SquareBooking,
} from "@/data/lateCheckin";
import { getTorontoToday, BUSINESS_TIME_ZONE } from "@/data/staffSchedule";
import { bumpSquareSyncVersion } from "@/data/squareSync";

const INACTIVE_STATUSES = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "COMPLETED", "NO_SHOW"]);
const CHECKED_IN_MARKER = "[CHECKED_IN]";
export const OWNER_CHECKIN_CALLBACK_PREFIX = "checkin:";

function checkInTimeFromNote(note: string) {
  return note.match(/\[TUI_CHECKED_IN:(\d{4}-\d{2}-\d{2}T[^\]]+)\]/)?.[1] ?? null;
}

function withCheckInMarkers(note: string, checkedInAt: string) {
  const marker = `${CHECKED_IN_MARKER} [TUI_CHECKED_IN:${checkedInAt}]`;
  const withoutOldMarkers = note.replace(/\s?\[CHECKED_IN\]/g, "").replace(/\s?\[TUI_CHECKED_IN(?::[^\]]+)?\]/g, "").trim();
  return `${withoutOldMarkers.slice(0, Math.max(0, 500 - marker.length - 1)).trim()} ${marker}`.trim();
}

function logNotificationFailure(channel: string, error: unknown) {
  console.error(`[v0] Owner check-in ${channel} notification failed:`, error instanceof Error ? error.message : error);
}

export async function executeOwnerCheckIn(bookingId: string) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(bookingId)) throw new Error("Invalid appointment.");

  const result = await square<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(bookingId)}`);
  const booking = result.booking;
  if (!booking || typeof booking.version !== "number" || !booking.start_at || !booking.customer_id) {
    throw new Error("Appointment could not be found on Square.");
  }
  if (INACTIVE_STATUSES.has(booking.status ?? "")) throw new Error("This appointment is cancelled or no longer active.");
  if (getTorontoToday(new Date(booking.start_at)) !== getTorontoToday()) {
    throw new Error("Check-in is available only for appointments scheduled today in Toronto.");
  }
  const expectedLocation = process.env.SQUARE_LOCATION_ID;
  if (expectedLocation && booking.location_id && booking.location_id !== expectedLocation) {
    throw new Error("This appointment is not at the salon location.");
  }

  const storedTimestamp = (await checkInTimestamps([bookingId])).get(bookingId) ?? null;
  const note = booking.seller_note ?? "";
  const noteTimestamp = checkInTimeFromNote(note);
  const hasPriorCheckIn = Boolean(storedTimestamp || note.includes(CHECKED_IN_MARKER) || noteTimestamp || note.includes("[TUI_CHECKED_IN]"));
  const checkedInAt = storedTimestamp
    ?? (noteTimestamp && Number.isFinite(Date.parse(noteTimestamp)) ? new Date(noteTimestamp).toISOString() : new Date().toISOString());

  if (!note.includes(CHECKED_IN_MARKER) || !noteTimestamp) {
    const sellerNote = withCheckInMarkers(note, checkedInAt);
    await square(`/bookings/${encodeURIComponent(bookingId)}`, "PUT", {
      booking: { version: booking.version, seller_note: sellerNote },
    });
    await bumpSquareSyncVersion("booking.checked-in.owner").catch((error) => {
      console.error("[v0] Owner check-in was not broadcast:", error instanceof Error ? error.message : error);
    });
  }

  const firstDatabaseCheckIn = await recordCheckIn(bookingId, new Date(checkedInAt));
  const customer = await squareCustomer(booking.customer_id).catch(() => undefined);
  const name = customerName(customer);
  const time = torontoTime(booking.start_at);
  const message = `✅ ${name} (${time}) đã được check-in`;

  if (firstDatabaseCheckIn) {
    const chatId = process.env.CHECKIN_GROUP_CHAT_ID?.trim() || process.env.OWNER_CHAT_ID?.trim();
    if (chatId) {
      await telegram("sendMessage", { chat_id: chatId, text: message }).catch((error) => logNotificationFailure("Telegram", error));
    }
    await notifyOwnerSms(message);
  }

  return {
    bookingId,
    customerName: name,
    appointmentTime: time,
    checkedInAt,
    alreadyCheckedIn: hasPriorCheckIn || !firstDatabaseCheckIn,
  };
}

export async function checkedInAtByBookingId(bookingIds: string[]) {
  return checkInTimestamps(bookingIds);
}

export function formatOwnerCheckInTimestamp(value: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TIME_ZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(value));
}
