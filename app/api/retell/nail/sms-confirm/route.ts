import {
  errorResponse,
  normalizeNorthAmericanPhone,
  parseRetellJson,
  readText,
  retellAuthError,
  RetellApiError,
} from "@/lib/retell-nail";

export async function sendBookingConfirmationSms(params: {
  phone: string;
  customerName?: string | null;
  service?: string | null;
  date?: string | null;
  time?: string | null;
  bookingId?: string | null;
}) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const fromNumber = process.env.TWILIO_PHONE_NUMBER?.trim();

  if (!accountSid || !authToken || !fromNumber) {
    throw new RetellApiError("Twilio SMS environment variables are not configured.", 503);
  }

  const to = normalizeNorthAmericanPhone(params.phone);
  const summaryParts = [
    params.service ? `Service: ${params.service}` : null,
    params.date ? `Date: ${params.date}` : null,
    params.time ? `Time: ${params.time}` : null,
    params.bookingId ? `Ref: ${params.bookingId}` : null,
  ].filter(Boolean);

  const bodyText = [
    `Tui Nail & Spa${params.customerName ? ` — Hi ${params.customerName}` : ""}: Your appointment is booked!`,
    summaryParts.length ? summaryParts.join(" | ") : null,
    "Reply with a number:",
    "1 = Confirm",
    "2 = Cancel appointment",
    "3 = Change date/time/service",
  ]
    .filter(Boolean)
    .join("\n");

  const form = new URLSearchParams({
    To: to,
    From: fromNumber,
    Body: bodyText,
  });

  const authHeader = Buffer.from(`${accountSid}:${authToken}`).toString("base64");
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${authHeader}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    cache: "no-store",
  });

  const data = (await res.json().catch(() => ({}))) as { sid?: string; message?: string };
  if (!res.ok) {
    throw new RetellApiError(data.message || `Twilio SMS failed with HTTP ${res.status}`, 502);
  }

  return { sent: true, sid: data.sid ?? null, to };
}

export async function POST(request: Request) {
  const authError = await retellAuthError(request);
  if (authError) return authError;

  try {
    const body = await parseRetellJson(request);
    const phone = readText(body.customer_phone ?? body.caller_phone, "customer_phone", 50, true);
    const customerName = readText(body.customer_name, "customer_name", 120, false);
    const service = readText(body.service, "service", 120, false);
    const date = readText(body.date, "date", 40, false);
    const time = readText(body.time, "time", 40, false);
    const bookingId = readText(body.booking_id, "booking_id", 128, false);

    const sms = await sendBookingConfirmationSms({
      phone: phone!,
      customerName,
      service,
      date,
      time,
      bookingId,
    });

    return Response.json({ ok: true, sms });
  } catch (error) {
    return errorResponse(error);
  }
}
