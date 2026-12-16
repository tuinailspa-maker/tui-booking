import { sql } from "drizzle-orm";
import { reportsDb } from "@/data/reports-db";
import type { FreshaEventType } from "@/data/freshaEmailParser";
import type { FreshaService } from "@/data/freshaBookingDetails";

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
  customerName: string | null;
  customerPhone: string | null;
  customerEmail: string | null;
  services: FreshaService[];
};

export type LatestFreshaBooking = {
  event_type: FreshaEventType;
  square_booking_id: string | null;
  technician: string | null;
  start_at: string | null;
  duration_minutes: number | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  services: FreshaService[] | null;
  seller_note: string | null;
};

export type FreshaEventRow = {
  event_key: string;
  event_type: FreshaEventType;
  status: string;
  booking_reference: string | null;
  technician: string | null;
  start_at: string | null;
  duration_minutes: number | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  services: FreshaService[] | null;
  square_booking_id: string | null;
  square_customer_source: string | null;
  error_message: string | null;
  received_at: string;
  cancelled_later: boolean;
  rescheduled_later: boolean;
  };

export async function claimFreshaEvent(details: FreshaEventDetails): Promise<"claimed" | "duplicate"> {
  const services = JSON.stringify(details.services);
  const inserted = await reportsDb.execute(sql`
    INSERT INTO fresha_email_webhook_events
      (event_key, event_type, booking_reference, technician, start_at, duration_minutes,
       old_technician, old_start_at, old_duration_minutes, customer_name, customer_phone, customer_email, services,
       status, updated_at)
    VALUES
      (${details.eventKey}, ${details.eventType}, ${details.bookingReference}, ${details.technician},
       ${details.startAt}, ${details.durationMinutes}, ${details.oldTechnician}, ${details.oldStartAt},
       ${details.oldDurationMinutes}, ${details.customerName}, ${details.customerPhone}, ${details.customerEmail},
       ${services}::jsonb, 'processing', now())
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
        old_duration_minutes = ${details.oldDurationMinutes},
        customer_name = ${details.customerName}, customer_phone = ${details.customerPhone},
        customer_email = ${details.customerEmail}, services = ${services}::jsonb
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
    SELECT event_type, square_booking_id, technician, start_at, duration_minutes,
           customer_name, customer_phone, customer_email, services, seller_note
    FROM fresha_email_webhook_events
    WHERE booking_reference = ${bookingReference} AND status = 'processed'
    ORDER BY received_at DESC, updated_at DESC
    LIMIT 1
  `);
  return (result.rows[0] as LatestFreshaBooking | undefined) ?? null;
}

/** Latest processed row for each "<reference>-G<n>" guest of a multi-guest Fresha booking. */
export async function getLatestFreshaGuestBookings(bookingReference: string): Promise<(LatestFreshaBooking & { booking_reference: string })[]> {
  const result = await reportsDb.execute(sql`
    SELECT DISTINCT ON (booking_reference) booking_reference, event_type, square_booking_id, technician, start_at, duration_minutes,
           customer_name, customer_phone, customer_email, services, seller_note
    FROM fresha_email_webhook_events
    WHERE booking_reference ~* ${`^${bookingReference.replace(/[^A-Za-z0-9_-]/g, "")}-G[0-9]{1,2}$`} AND status = 'processed'
    ORDER BY booking_reference, received_at DESC, updated_at DESC
  `);
  return result.rows as (LatestFreshaBooking & { booking_reference: string })[];
}

export async function markFreshaEventProcessed(
  eventKey: string,
  squareBookingId: string | null,
  extra: { squareCustomerId?: string | null; squareCustomerSource?: string | null; sellerNote?: string | null } = {},
) {
  await reportsDb.execute(sql`
    UPDATE fresha_email_webhook_events
    SET status = 'processed', square_booking_id = ${squareBookingId}, error_message = NULL, updated_at = now(),
        square_customer_id = COALESCE(${extra.squareCustomerId ?? null}, square_customer_id),
        square_customer_source = COALESCE(${extra.squareCustomerSource ?? null}, square_customer_source),
        seller_note = COALESCE(${extra.sellerNote ?? null}, seller_note)
    WHERE event_key = ${eventKey}
  `);
}

export async function updateFreshaEventCustomer(
  eventKey: string,
  input: { customer: { name: string | null; phone: string | null; email: string | null }; services: FreshaService[] },
) {
  await reportsDb.execute(sql`
    UPDATE fresha_email_webhook_events
    SET customer_name = ${input.customer.name}, customer_phone = ${input.customer.phone},
        customer_email = ${input.customer.email}, services = ${JSON.stringify(input.services)}::jsonb, updated_at = now()
    WHERE event_key = ${eventKey}
  `);
}

/** Events whose appointment (or, when unparsed, receipt) falls on the given Toronto calendar day. */
export async function listFreshaEventsForDate(date: string): Promise<FreshaEventRow[]> {
  const result = await reportsDb.execute(sql`
    SELECT e.event_key, e.event_type, e.status, e.booking_reference, e.technician, e.start_at, e.duration_minutes,
           e.customer_name, e.customer_phone, e.customer_email, e.services, e.square_booking_id, e.square_customer_source,
           e.error_message, e.received_at,
           (e.event_type <> 'BOOKING_CANCELLED' AND EXISTS (
             SELECT 1 FROM fresha_email_webhook_events c
             WHERE c.event_type = 'BOOKING_CANCELLED' AND c.status = 'processed'
               AND c.event_key <> e.event_key AND c.received_at >= e.received_at
               AND ((e.booking_reference IS NOT NULL AND c.booking_reference = e.booking_reference)
                 OR (e.square_booking_id IS NOT NULL AND c.square_booking_id = e.square_booking_id)
                 OR (e.technician IS NOT NULL AND e.start_at IS NOT NULL
                     AND lower(COALESCE(c.old_technician, c.technician)) = lower(e.technician)
                     AND abs(extract(epoch FROM (COALESCE(c.old_start_at, c.start_at) - e.start_at))) <= 60
                     AND (c.booking_reference IS NULL OR e.booking_reference IS NULL OR c.booking_reference = e.booking_reference)))
  )) AS cancelled_later,
  (e.event_type <> 'BOOKING_CANCELLED' AND e.booking_reference IS NOT NULL AND EXISTS (
  SELECT 1 FROM fresha_email_webhook_events r
  WHERE r.event_type = 'BOOKING_RESCHEDULED' AND r.status = 'processed'
  AND r.event_key <> e.event_key AND r.received_at > e.received_at
  AND r.booking_reference = e.booking_reference
  )) AS rescheduled_later
  FROM fresha_email_webhook_events e
    WHERE (e.start_at AT TIME ZONE 'America/Toronto')::date = ${date}::date
       OR (e.start_at IS NULL AND (e.received_at AT TIME ZONE 'America/Toronto')::date = ${date}::date)
    ORDER BY e.start_at ASC NULLS LAST, e.received_at ASC
    LIMIT 200
  `);
  return result.rows as FreshaEventRow[];
}

/** Cancellation emails often omit the slot; record the slot that was actually released so /admin shows it on the right day. */
export async function fillFreshaCancelledSlot(
  eventKey: string,
  slot: { technician: string | null; startAt: string | null; durationMinutes: number | null },
) {
  await reportsDb.execute(sql`
    UPDATE fresha_email_webhook_events
    SET technician = COALESCE(technician, ${slot.technician}),
        start_at = COALESCE(start_at, ${slot.startAt}),
        duration_minutes = COALESCE(duration_minutes, ${slot.durationMinutes}),
        old_technician = COALESCE(old_technician, ${slot.technician}),
        old_start_at = COALESCE(old_start_at, ${slot.startAt}),
        old_duration_minutes = COALESCE(old_duration_minutes, ${slot.durationMinutes}),
        updated_at = now()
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
