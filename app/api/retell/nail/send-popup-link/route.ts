import { sendSms, TwilioApiError, TwilioConfigurationError } from "@/data/lateCheckin";
import { prepareRetellCallContact } from "@/data/retellCallContacts";
import { authorizeRetellConfigured, errorResponse, normalizeNorthAmericanPhone, parseRetellJson, readCallId, readLanguage, readText, RetellApiError } from "@/lib/retell-nail";

const smsCopy = {
  en: (url: string) => `Confirm your caller details: ${url}`,
  fr: (url: string) => `Confirmez vos coordonnées : ${url}`,
  vi: (url: string) => `Xác nhận thông tin người gọi: ${url}`,
};

export async function POST(request: Request) {
  if (!authorizeRetellConfigured(request)) {
    return Response.json({ ok: false, error: "Unauthorized webhook request." }, { status: 401 });
  }

  try {
    const body = await parseRetellJson(request);
    const callId = readCallId(body.call_id)!;
    const callerPhone = normalizeNorthAmericanPhone(readText(body.caller_phone, "caller_phone", 50)!);
    const language = readLanguage(body.language);
    const shouldSend = await prepareRetellCallContact(callId, callerPhone);

    if (shouldSend) {
      const link = new URL("https://book.tuinailspa.ca/verify-caller");
      link.searchParams.set("call_id", callId);
      link.searchParams.set("phone", callerPhone);
      link.searchParams.set("lang", language);
      await sendSms(callerPhone, smsCopy[language](link.toString()));
    }

    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof TwilioApiError) {
      console.error("[v0] Twilio rejected caller verification SMS:", { code: error.code, status: error.statusCode });
      return Response.json({ ok: false, error: "Twilio rejected the SMS request.", code: error.code, message: error.twilioMessage }, { status: error.statusCode });
    }
    if (error instanceof TwilioConfigurationError) {
      return Response.json({ ok: false, error: error.message }, { status: 503 });
    }
    if (error instanceof RetellApiError) return errorResponse(error);
    return errorResponse(error);
  }
}
