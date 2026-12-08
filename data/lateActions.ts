import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { checkinPool, square, telegram, type SquareBooking } from "@/data/lateCheckin";
import { fetchBusyWindows, overlapsBusy } from "@/data/squareStaff";
import { isWithinBusinessHours } from "@/data/staffSchedule";
import { bumpSquareSyncVersion } from "@/data/squareSync";

export const BOOKING_URL = "https://book.tuinailspa.ca";
export const LATE_ACTION_URL = `${BOOKING_URL}/late-action`;
export type LateAction = "push15" | "cancel" | "rebook";

const ACTIVE_STATUSES = new Set(["ACCEPTED", "PENDING"]);
const INACTIVE_STATUSES = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "COMPLETED", "NO_SHOW"]);

function tokenDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function constantTimeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function issueLateActionToken(bookingId: string) {
  const token = randomBytes(32).toString("base64url");
  const result = await checkinPool.query(
    `INSERT INTO booking_late_actions (booking_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '48 hours')
     ON CONFLICT (booking_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, action = NULL, action_at = NULL, updated_at = now()
     WHERE booking_late_actions.action_at IS NULL AND (booking_late_actions.action IS NULL OR booking_late_actions.expires_at <= now())
     RETURNING booking_id`,
    [bookingId, tokenDigest(token)],
  );
  if (!result.rowCount) {
    const existing = await checkinPool.query<{ token_hash: string; expires_at: Date; action_at: Date | null }>(
      `SELECT token_hash, expires_at, action_at FROM booking_late_actions WHERE booking_id = $1`, [bookingId],
    );
    const row = existing.rows[0];
    if (!row || row.action_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
    // The current token is never recoverable from its hash; don't send a link that cannot work.
    return null;
  }
  return token;
}

export async function isLateActionTokenValid(bookingId: string, token: string) {
  if (token.length < 32 || token.length > 128) return false;
  const result = await checkinPool.query<{ token_hash: string }>(
    `SELECT token_hash FROM booking_late_actions WHERE booking_id = $1 AND expires_at > now() AND action IS NULL AND action_at IS NULL`, [bookingId],
  );
  const stored = result.rows[0]?.token_hash;
  return Boolean(stored && constantTimeEqual(stored, tokenDigest(token)));
}

export async function claimLateAction(bookingId: string, action: LateAction, token?: string) {
  const result = token
    ? await checkinPool.query(
      `UPDATE booking_late_actions SET action = $3, action_at = NULL, updated_at = now()
       WHERE booking_id = $1 AND token_hash = $2 AND expires_at > now() AND action IS NULL AND action_at IS NULL
       RETURNING booking_id`,
      [bookingId, tokenDigest(token), `processing:${action}`],
    )
    : await checkinPool.query(
      `INSERT INTO booking_late_actions (booking_id, token_hash, expires_at, action)
       VALUES ($1, '', now() + interval '48 hours', $2)
       ON CONFLICT (booking_id) DO UPDATE SET action = EXCLUDED.action, action_at = NULL, updated_at = now()
       WHERE booking_late_actions.action_at IS NULL AND booking_late_actions.action IS NULL AND booking_late_actions.expires_at > now()
       RETURNING booking_id`,
      [bookingId, `processing:${action}`],
    );
  return (result.rowCount ?? 0) === 1;
}

export async function finishLateAction(bookingId: string, action: LateAction) {
  await checkinPool.query(
    `UPDATE booking_late_actions SET action = $2, action_at = now(), updated_at = now() WHERE booking_id = $1 AND action = $3 AND action_at IS NULL`,
    [bookingId, action, `processing:${action}`],
  );
}

export async function releaseLateAction(bookingId: string, action: LateAction) {
  await checkinPool.query(
    `UPDATE booking_late_actions SET action = NULL, updated_at = now() WHERE booking_id = $1 AND action = $2 AND action_at IS NULL`,
    [bookingId, `processing:${action}`],
  );
}

async function getBooking(bookingId: string) {
  const result = await square<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(bookingId)}`);
  if (!result.booking || typeof result.booking.version !== "number") throw new Error("Appointment not found on Square.");
  return result.booking;
}

function isActive(booking: SquareBooking) {
  return !INACTIVE_STATUSES.has(booking.status ?? "") && (!booking.status || ACTIVE_STATUSES.has(booking.status));
}

async function assertNextSlotAvailable(booking: SquareBooking, nextStart: string) {
  const locationId = process.env.SQUARE_LOCATION_ID;
  const segments = booking.appointment_segments ?? [];
  if (!locationId || !segments.length || segments.some((segment) => !segment.service_variation_id || !segment.team_member_id)) {
    throw new Error("Square could not verify every service and technician for this appointment. Please cancel or rebook instead.");
  }
  const startMs = Date.parse(nextStart);
  if (!Number.isFinite(startMs)) throw new Error("Square returned an invalid appointment time.");
  const availability = await square<{ availabilities?: { start_at?: string; appointment_segments?: { duration_minutes?: number; team_member_id?: string; service_variation_id?: string }[] }[] }>(
    "/bookings/availability/search",
    "POST",
    { query: { filter: {
      start_at_range: { start_at: new Date(startMs).toISOString(), end_at: new Date(startMs + 60_000).toISOString() },
      location_id: locationId,
      segment_filters: segments.map((segment) => ({
        service_variation_id: segment.service_variation_id,
        team_member_id_filter: { any: [segment.team_member_id] },
      })),
    } } },
  );
  const exact = (availability.availabilities ?? []).find((item) => item.start_at && Math.abs(Date.parse(item.start_at) - startMs) < 1000);
  const actual = exact?.appointment_segments ?? [];
  const exactMatch = Boolean(exact && actual.length === segments.length && segments.every((expected, index) =>
    actual[index]?.team_member_id === expected.team_member_id
    && actual[index]?.service_variation_id === expected.service_variation_id
    && (expected.duration_minutes == null || actual[index]?.duration_minutes === expected.duration_minutes)
  ));
  if (exactMatch) return;

  // A +15-minute move can overlap the same Square booking being moved. If the only
  // conflict is that booking, let Square's versioned update make the final availability decision.
  const duration = segments.reduce((total, segment) => total + (segment.duration_minutes ?? 0), 0);
  if (!duration || !isWithinBusinessHours(nextStart, duration)) throw new Error("NEXT_SLOT_UNAVAILABLE");
  let offsetMinutes = 0;
  for (const segment of segments) {
    const segmentStart = startMs + offsetMinutes * 60_000;
    const segmentEnd = segmentStart + (segment.duration_minutes ?? 0) * 60_000;
    const busy = await fetchBusyWindows(locationId, segment.team_member_id!, segmentStart, segmentEnd);
    if (overlapsBusy(busy, segmentStart, segmentEnd, [booking.id])) throw new Error("NEXT_SLOT_UNAVAILABLE");
    offsetMinutes += segment.duration_minutes ?? 0;
  }
}

async function cancelSquareBooking(booking: SquareBooking) {
  if (INACTIVE_STATUSES.has(booking.status ?? "")) return booking;
  const result = await square<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(booking.id)}/cancel`, "POST", {
    idempotency_key: `tui-late-cancel-${booking.id}-${booking.version}`.slice(0, 128),
    booking_version: booking.version,
  });
  await bumpSquareSyncVersion("booking.late.cancelled").catch(() => undefined);
  return result.booking ?? booking;
}

export async function executeLateAction(bookingId: string, action: LateAction) {
  const booking = await getBooking(bookingId);
  if (!isActive(booking)) throw new Error("This appointment is no longer active.");

  if (action === "push15") {
    if (!booking.start_at) throw new Error("Appointment time is missing on Square.");
    const start = new Date(Date.parse(booking.start_at) + 15 * 60_000).toISOString();
    await assertNextSlotAvailable(booking, start);
    const marker = "[PUSHED_15M]";
    const note = booking.seller_note ?? "";
    const updatedNote = note.includes(marker) ? note : `${note.slice(0, 500 - marker.length - 1)} ${marker}`.trim();
    try {
      const result = await square<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(bookingId)}`, "PUT", {
        booking: { version: booking.version, start_at: start, seller_note: updatedNote.slice(0, 500) },
      });
      await bumpSquareSyncVersion("booking.late.pushed15").catch(() => undefined);
      return { booking: result.booking ?? { ...booking, start_at: start }, message: "Appointment moved 15 minutes later." };
    } catch {
      throw new Error("NEXT_SLOT_UNAVAILABLE");
    }
  }

  await cancelSquareBooking(booking);
  return {
    booking,
    message: action === "cancel" ? "Appointment cancelled on Square." : "Late appointment cancelled; the guest can book a new time.",
  };
}

export async function notifyOwnerLateAction(bookingId: string, status: string) {
  const chatId = process.env.OWNER_CHAT_ID;
  if (!chatId) return false;
  try {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `${status}\nBooking: ${bookingId}\nĐặt lịch mới / Book again: ${BOOKING_URL}`,
      reply_markup: { inline_keyboard: [[{ text: "📅 Đặt lịch mới / Book again", url: BOOKING_URL }]] },
    });
    return true;
  } catch (error) {
    console.error("Late action owner notification failed:", error instanceof Error ? error.message : error);
    return false;
  }
}
