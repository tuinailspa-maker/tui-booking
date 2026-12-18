import {
  errorResponse,
  parseRetellJson,
  readText,
  retellAuthError,
} from "@/lib/retell-nail";
import { sendBookingConfirmationSms } from "@/lib/booking-sms";


export async function POST(request: Request) {
  const authError = await retellAuthError(request);
  if (authError) return authError;

  try {
    const body = await parseRetellJson(request);
    const phone = readText(
      body.customer_phone ?? body.caller_phone,
      "customer_phone",
      50,
      true,
    );
    const customerName = readText(body.customer_name, "customer_name", 120, false);
    const service = readText(body.service, "service", 120, false);
    const date = readText(body.date, "date", 40, false);
    const time = readText(body.time, "time", 40, false);
    const startAtIso = readText(body.start_at, "start_at", 60, false);
    const bookingId = readText(body.booking_id, "booking_id", 128, false);
    const language = readText(body.language ?? body.lang, "language", 10, false);

    const sms = await sendBookingConfirmationSms({
      phone: phone!,
      customerName,
      service,
      startAtIso,
      date,
      time,
      bookingId,
      language,
    });

    return Response.json({ ok: true, sms });
  } catch (error) {
    return errorResponse(error);
  }
}
