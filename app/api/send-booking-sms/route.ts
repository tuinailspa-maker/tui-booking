import { NextResponse } from "next/server";
import { isVerifiedAdmin } from "@/data/teamAccess";
import { buildE164 } from "@/data/phone";
import { sendSms, square, squareCustomer, TwilioApiError, TwilioConfigurationError } from "@/data/lateCheckin";

const NO_STORE = { "Cache-Control": "no-store" };
const MESSAGE_PREFIX = "[Kia Carnival Ride & Shopping]";
const MAX_MESSAGE_LENGTH = 1500;
const BOOKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

type SquareBooking = { customer_id?: string };

export async function POST(request: Request) {
  if (!await isVerifiedAdmin(request)) {
    return NextResponse.json({ ok: false, error: "Admin authentication required." }, { status: 401, headers: NO_STORE });
  }

  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > 8192) {
    return NextResponse.json({ ok: false, error: "Request body is too large." }, { status: 413, headers: NO_STORE });
  }

  const rawBody = await request.text();
  if (rawBody.length > 8192) {
    return NextResponse.json({ ok: false, error: "Request body is too large." }, { status: 413, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ ok: false, error: "Provide a valid JSON request body." }, { status: 400, headers: NO_STORE });
  }

  const bookingId = typeof body === "object" && body !== null && "bookingId" in body && typeof body.bookingId === "string"
    ? body.bookingId.trim()
    : "";
  const messageBody = typeof body === "object" && body !== null && "message" in body && typeof body.message === "string"
    ? body.message.trim()
    : "";

  if (!BOOKING_ID_PATTERN.test(bookingId)) {
    return NextResponse.json({ ok: false, error: "Provide a valid bookingId." }, { status: 400, headers: NO_STORE });
  }
  if (!messageBody || messageBody.length > MAX_MESSAGE_LENGTH) {
    return NextResponse.json({ ok: false, error: `Message must be between 1 and ${MAX_MESSAGE_LENGTH} characters.` }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await square<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(bookingId)}`);
    const customerId = result.booking?.customer_id;
    if (!customerId) {
      return NextResponse.json({ ok: false, error: "This booking has no linked customer phone number." }, { status: 422, headers: NO_STORE });
    }

    const customer = await squareCustomer(customerId);
    const recipient = customer?.phone_number ? buildE164("1", customer.phone_number) : null;
    if (!recipient) {
      return NextResponse.json({ ok: false, error: "The booking customer does not have a valid phone number." }, { status: 422, headers: NO_STORE });
    }

    const message = messageBody.startsWith(MESSAGE_PREFIX) ? messageBody : `${MESSAGE_PREFIX} ${messageBody}`;
    const sms = await sendSms(recipient, message);
    return NextResponse.json({ ok: true, sms: { sent: true, ...sms } }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof TwilioApiError) {
      return NextResponse.json(
        { ok: false, error: error.twilioMessage, code: error.code },
        { status: 502, headers: NO_STORE },
      );
    }
    if (error instanceof TwilioConfigurationError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: 503, headers: NO_STORE });
    }
    console.error("[v0] Booking SMS send failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ ok: false, error: "Booking SMS could not be sent." }, { status: 502, headers: NO_STORE });
  }
}
