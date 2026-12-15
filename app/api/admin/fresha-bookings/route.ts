import { NextResponse } from "next/server";
import { verifyAdminSession } from "@/data/teamAccess";
import { listFreshaEventsForDate } from "@/data/freshaWebhookStore";

const NO_STORE = { "Cache-Control": "no-store" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: Request) {
  const session = await verifyAdminSession(request);
  if (!session) return NextResponse.json({ error: "Admin authentication required." }, { status: 401, headers: NO_STORE });
  const date = new URL(request.url).searchParams.get("date") ?? "";
  if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) {
    return NextResponse.json({ error: "A valid date (YYYY-MM-DD) is required." }, { status: 400, headers: NO_STORE });
  }
  try {
    const isOwner = session.role === "owner";
    const rows = await listFreshaEventsForDate(date);
    const events = rows
      .filter((row) => isOwner || !row.technician || row.technician.toLowerCase() === session.name.toLowerCase())
      .map((row) => ({
        eventType: row.event_type,
        status: row.status,
        bookingReference: row.booking_reference,
        technician: row.technician,
        startAt: row.start_at ? new Date(row.start_at).toISOString() : null,
        durationMinutes: row.duration_minutes,
        customerName: row.customer_name,
        customerPhone: isOwner ? row.customer_phone : null,
        customerEmail: isOwner ? row.customer_email : null,
        services: Array.isArray(row.services) ? row.services : [],
        squareBookingId: row.square_booking_id,
        squareCustomerSource: row.square_customer_source,
        errorMessage: isOwner ? row.error_message : null,
        receivedAt: new Date(row.received_at).toISOString(),
        cancelledOnFresha: Boolean(row.cancelled_later),
        rescheduledOnFresha: Boolean(row.rescheduled_later) && !row.cancelled_later,
      }));
    return NextResponse.json({ events, role: session.role }, { headers: NO_STORE });
  } catch (error) {
    console.error(JSON.stringify({ service: "admin-fresha-bookings", event: "list_failed", error: error instanceof Error ? error.message.slice(0, 300) : String(error) }));
    return NextResponse.json({ error: "Could not load Fresha bookings." }, { status: 500, headers: NO_STORE });
  }
}
