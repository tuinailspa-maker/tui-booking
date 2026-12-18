import { createHash } from "node:crypto";
import {
  findSquareCustomerByPhone,
  normalizeNorthAmericanPhone,
  requireSquareLocation,
  squareRequest,
} from "@/lib/retell-nail";

type SquareBooking = {
  id: string;
  version?: number;
  status?: string;
  start_at?: string;
  customer_note?: string;
};

function twimlMessage(text: string) {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escaped}</Message></Response>`,
    {
      status: 200,
      headers: { "Content-Type": "text/xml; charset=utf-8" },
    },
  );
}

async function getLatestUpcomingBooking(
  customerId: string,
  locationId: string,
): Promise<SquareBooking | null> {
  const url = new URL("https://connect.squareup.com/v2/bookings");
  url.searchParams.set("location_id", locationId);
  url.searchParams.set("customer_id", customerId);
  url.searchParams.set("start_at_min", new Date(Date.now() - 15 * 60 * 1000).toISOString());
  url.searchParams.set("limit", "20");

  const res = await squareRequest<{ bookings?: SquareBooking[] }>(
    `/bookings${url.search}`,
    { method: "GET" },
  );

  const now = Date.now();
  const upcoming = (res.bookings ?? [])
    .filter(
      (b) =>
        ["ACCEPTED", "PENDING"].includes(b.status ?? "") &&
        typeof b.start_at === "string" &&
        Date.parse(b.start_at) >= now - 15 * 60 * 1000,
    )
    .sort((a, b) => Date.parse(a.start_at!) - Date.parse(b.start_at!));

  return upcoming[0] ?? null;
}

export async function POST(request: Request) {
  try {
    const raw = await request.text();
    const params = new URLSearchParams(raw);
    const fromRaw = (params.get("From") ?? "").trim();
    const choice = (params.get("Body") ?? "").trim();

    if (!fromRaw) {
      return twimlMessage("Tui Nail & Spa: Missing sender phone number.");
    }

    const phone = normalizeNorthAmericanPhone(fromRaw);
    const locationId = requireSquareLocation();
    const customer = await findSquareCustomerByPhone(phone);

    if (!customer) {
      return twimlMessage(
        "Tui Nail & Spa: We could not find your profile. Please call us to update your booking.",
      );
    }

    const booking = await getLatestUpcomingBooking(customer.id, locationId);
    if (!booking) {
      return twimlMessage(
        "Tui Nail & Spa: No upcoming active appointment was found on your profile.",
      );
    }

    if (choice === "1") {
      if (typeof booking.version === "number") {
        const updatedNote = [booking.customer_note, "[SMS CONFIRMED: 1]"]
          .filter(Boolean)
          .join(" ")
          .slice(0, 450);

        await squareRequest(`/bookings/${encodeURIComponent(booking.id)}`, {
          method: "PUT",
          body: JSON.stringify({
            idempotency_key: createHash("sha256")
              .update(`sms-confirm:${booking.id}:${booking.version}`)
              .digest("hex"),
            booking: {
              version: booking.version,
              customer_note: updatedNote,
            },
          }),
        });
      }

      return twimlMessage(
        "1 confirmed! Your appointment at Tui Nail & Spa is confirmed on Square. See you soon!",
      );
    }

    if (choice === "2") {
      if (typeof booking.version !== "number") {
        return twimlMessage(
          "Tui Nail & Spa: Could not verify booking version to cancel. Please call us.",
        );
      }

      await squareRequest(`/bookings/${encodeURIComponent(booking.id)}/cancel`, {
        method: "POST",
        body: JSON.stringify({
          idempotency_key: createHash("sha256")
            .update(`sms-cancel:${booking.id}:${booking.version}`)
            .digest("hex"),
          booking_version: booking.version,
        }),
      });

      return twimlMessage(
        "2 cancelled! Your appointment has been cancelled on Square.",
      );
    }

    if (choice === "3") {
      return twimlMessage(
        "3 change request noted! Reply with your preferred new date and time (and service if changing), or call us and we will check availability and update your booking.",
      );
    }

    return twimlMessage(
      "Tui Nail & Spa: Please reply 1 to Confirm, 2 to Cancel, or 3 to Change your appointment.",
    );
  } catch (err) {
    console.error("[sms/reply] error:", err);
    return twimlMessage(
      "Tui Nail & Spa: Sorry, we had trouble processing your reply. Please call us for assistance.",
    );
  }
}

export async function GET() {
  return Response.json({ ok: true, endpoint: "/api/sms/reply" });
}
