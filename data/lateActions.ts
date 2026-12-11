import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { checkinPool, square, SquareApiError, telegram, type SquareBooking } from "@/data/lateCheckin";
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
  if (!result.booking || result.booking.id !== bookingId || typeof result.booking.version !== "number") {
    throw new Error("Appointment not found on Square.");
  }
  return result.booking;
}

function isActive(booking: SquareBooking) {
  return !INACTIVE_STATUSES.has(booking.status ?? "") && (!booking.status || ACTIVE_STATUSES.has(booking.status));
}

async function assertNextSlotAvailable(booking: SquareBooking, nextStart: string) {
  const configuredLocationId = process.env.SQUARE_LOCATION_ID;
  const locationId = booking.location_id || configuredLocationId;
  const segments = booking.appointment_segments ?? [];
  if (!locationId || !segments.length || segments.some((segment) => !segment.service_variation_id || !segment.team_member_id || !segment.duration_minutes)) {
    console.error("[v0] Cannot verify Square late-push booking details", {
      bookingId: booking.id,
      bookingLocationId: booking.location_id,
      configuredLocationId,
      segmentCount: segments.length,
    });
    throw new Error("BOOKING_DETAILS_UNAVAILABLE");
  }
  const startMs = Date.parse(nextStart);
  if (!Number.isFinite(startMs)) throw new Error("BOOKING_DETAILS_UNAVAILABLE");
  const availability = await square<{ availabilities?: Array<{ start_at?: string; appointment_segments?: Array<{ duration_minutes?: number; team_member_id?: string; service_variation_id?: string }> }> }>(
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
  const exactMatch = Boolean(exact && actual.length === segments.length && segments.every((expected) =>
    actual.some((candidate) => candidate.team_member_id === expected.team_member_id
      && candidate.service_variation_id === expected.service_variation_id
      && candidate.duration_minutes === expected.duration_minutes)
  ));
  if (exactMatch) return;

  const duration = segments.reduce((total, segment) => total + (segment.duration_minutes ?? 0), 0);
  if (!duration || !isWithinBusinessHours(nextStart, duration)) throw new Error("NEXT_SLOT_UNAVAILABLE");

  // Square may omit a target that overlaps the booking being moved. Permit only that
  // specific case after checking other bookings for every assigned team-member segment.
  const currentStartMs = Date.parse(booking.start_at ?? "");
  const currentEndMs = currentStartMs + duration * 60_000;
  if (!Number.isFinite(currentStartMs) || startMs >= currentEndMs || startMs + duration * 60_000 <= currentStartMs) {
    throw new Error("NEXT_SLOT_UNAVAILABLE");
  }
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
    const currentStartMs = Date.parse(booking.start_at);
    if (!Number.isFinite(currentStartMs)) throw new Error("BOOKING_DETAILS_UNAVAILABLE");
    // Date arithmetic advances the appointment by 15 elapsed minutes and toISOString
    // sends Square an unambiguous ISO-8601 UTC timestamp across Toronto DST changes.
    const start = new Date(currentStartMs + 15 * 60_000).toISOString();
    await assertNextSlotAvailable(booking, start);
    const marker = "[PUSHED_15M]";
    const note = booking.seller_note ?? "";
    const updatedNote = note.includes(marker) ? note : `${note.slice(0, 500 - marker.length - 1)} ${marker}`.trim();
    let result: { booking?: SquareBooking };
    try {
      result = await square<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(bookingId)}`, "PUT", {
        booking: { version: booking.version, location_id: booking.location_id || process.env.SQUARE_LOCATION_ID, start_at: start, appointment_segments: booking.appointment_segments, seller_note: updatedNote.slice(0, 500) },
      });
    } catch (error) {
      if (error instanceof SquareApiError && [409, 422].includes(error.httpStatus)) {
        const latest = await getBooking(bookingId).catch(() => null);
        if (latest && !isActive(latest)) throw new Error("APPOINTMENT_INACTIVE");
        if (latest && latest.start_at !== booking.start_at) throw new Error("APPOINTMENT_CHANGED");
        throw new Error("NEXT_SLOT_UNAVAILABLE");
      }
      throw error;
    }
    if (result.booking && (result.booking.id !== bookingId || result.booking.location_id !== (booking.location_id || process.env.SQUARE_LOCATION_ID))) {
      console.error("[v0] Square late-push response did not match requested booking", {
        requestedBookingId: bookingId,
        returnedBookingId: result.booking.id,
        requestedLocationId: booking.location_id || process.env.SQUARE_LOCATION_ID,
        returnedLocationId: result.booking.location_id,
      });
      throw new Error("SQUARE_BOOKING_MISMATCH");
    }
    await bumpSquareSyncVersion("booking.late.pushed15").catch(() => undefined);
    return { booking: result.booking ?? { ...booking, start_at: start }, message: "Appointment moved 15 minutes later." };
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
