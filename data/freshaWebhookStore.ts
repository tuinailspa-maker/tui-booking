import { sql } from "drizzle-orm";
import { reportsDb } from "@/data/reports-db";
import type { FreshaEventType } from "@/data/freshaEmailParser";

export type FreshaEventDetails = {
  eventKey: string;
  eventType: FreshaEventType;
  bookingReference: string | null;
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
  oldTechnician: string | null;
  oldStartAt: string | null;
  oldDurationMinutes: number | null;
};

export type LatestFreshaBooking = {
  event_type: FreshaEventType;
  square_booking_id: string | null;
  technician: string | null;
  start_at: string | null;
  duration_minutes: number | null;
};

export async function claimFreshaEvent(details: FreshaEventDetails): Promise<"claimed" | "duplicate"> {
  const inserted = await reportsDb.execute(sql`
    INSERT INTO fresha_email_webhook_events
      (event_key, event_type, booking_reference, technician, start_at, duration_minutes,
       old_technician, old_start_at, old_duration_minutes, status, updated_at)
    VALUES
      (${details.eventKey}, ${details.eventType}, ${details.bookingReference}, ${details.technician},
       ${details.startAt}, ${details.durationMinutes}, ${details.oldTechnician}, ${details.oldStartAt},
       ${details.oldDurationMinutes}, 'processing', now())
    ON CONFLICT (event_key) DO NOTHING
    RETURNING event_key
  `);
  if (inserted.rows.length) return "claimed";

  const reclaimed = await reportsDb.execute(sql`
    UPDATE fresha_email_webhook_events
    SET status = 'processing', error_message = NULL, updated_at = now(),
        event_type = ${details.eventType}, booking_reference = ${details.bookingReference},
        technician = ${details.technician}, start_at = ${details.startAt}, duration_minutes = ${details.durationMinutes},
        old_technician = ${details.oldTechnician}, old_start_at = ${details.oldStartAt},
        old_duration_minutes = ${details.oldDurationMinutes}
    WHERE event_key = ${details.eventKey}
      AND (status = 'failed' OR (status = 'processing' AND updated_at < now() - interval '10 minutes'))
    RETURNING event_key
  `);
  return reclaimed.rows.length ? "claimed" : "duplicate";
}

export async function getFreshaEventStatus(eventKey: string): Promise<string | null> {
  const result = await reportsDb.execute(sql`
    SELECT status
    FROM fresha_email_webhook_events
    WHERE event_key = ${eventKey}
    LIMIT 1
  `);
  const row = result.rows[0] as { status?: string } | undefined;
  return row?.status ?? null;
}

export async function getLatestFreshaBooking(bookingReference: string): Promise<LatestFreshaBooking | null> {
  const result = await reportsDb.execute(sql`
    SELECT event_type, square_booking_id, technician, start_at, duration_minutes
    FROM fresha_email_webhook_events
    WHERE booking_reference = ${bookingReference} AND status = 'processed'
    ORDER BY received_at DESC, updated_at DESC
    LIMIT 1
  `);
  return (result.rows[0] as LatestFreshaBooking | undefined) ?? null;
}

export async function markFreshaEventProcessed(eventKey: string, squareBookingId: string | null) {
  await reportsDb.execute(sql`
    UPDATE fresha_email_webhook_events
    SET status = 'processed', square_booking_id = ${squareBookingId}, error_message = NULL, updated_at = now()
    WHERE event_key = ${eventKey}
  `);
}

export async function markFreshaEventFailed(eventKey: string, message: string) {
  await reportsDb.execute(sql`
    UPDATE fresha_email_webhook_events
    SET status = 'failed', error_message = ${message.slice(0, 1000)}, updated_at = now()
    WHERE event_key = ${eventKey}
  `);
}
