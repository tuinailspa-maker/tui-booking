import { sql } from "drizzle-orm";
import { reportsDb } from "@/data/reports-db";

export type FreshaEventDetails = {
  eventKey: string;
  bookingReference: string | null;
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
};

export async function claimFreshaEvent(details: FreshaEventDetails): Promise<"claimed" | "duplicate"> {
  const inserted = await reportsDb.execute(sql`
    INSERT INTO fresha_email_webhook_events
      (event_key, booking_reference, technician, start_at, duration_minutes, status, updated_at)
    VALUES
      (${details.eventKey}, ${details.bookingReference}, ${details.technician}, ${details.startAt}, ${details.durationMinutes}, 'processing', now())
    ON CONFLICT (event_key) DO NOTHING
    RETURNING event_key
  `);
  if (inserted.rows.length) return "claimed";

  const reclaimed = await reportsDb.execute(sql`
    UPDATE fresha_email_webhook_events
    SET status = 'processing', error_message = NULL, updated_at = now(),
        booking_reference = ${details.bookingReference}, technician = ${details.technician},
        start_at = ${details.startAt}, duration_minutes = ${details.durationMinutes}
    WHERE event_key = ${details.eventKey}
      AND (status = 'failed' OR (status = 'processing' AND updated_at < now() - interval '10 minutes'))
    RETURNING event_key
  `);
  return reclaimed.rows.length ? "claimed" : "duplicate";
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
