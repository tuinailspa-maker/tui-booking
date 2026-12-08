import { getConfiguredTwilioFromNumber, sendSms, TwilioApiError, TwilioConfigurationError } from "@/data/lateCheckin";
import { prepareRetellCallContact } from "@/data/retellCallContacts";
import { retellAuthError, errorResponse, normalizeNorthAmericanPhone, parseRetellJson, readCallId, readLanguage, readText, RetellApiError } from "@/lib/retell-nail";

const smsCopy = {
  en: (url: string) => `Confirm your caller details: ${url}`,
  fr: (url: string) => `Confirmez vos coordonnées : ${url}`,
  vi: (url: string) => `Xác nhận thông tin người gọi: ${url}`,
};

export async function POST(request: Request) {
  const authError = retellAuthError(request);
  if (authError) return authError;

  try {
    const body = await parseRetellJson(request);
    const callId = readCallId(body.call_id)!;
    const callerPhone = normalizeNorthAmericanPhone(readText(body.caller_phone, "caller_phone", 50)!);
    const expectedFromInput = readText(body.expected_from, "expected_from", 50, false);
    const language = readLanguage(body.language);

    if (expectedFromInput) {
      const configuredFrom = getConfiguredTwilioFromNumber();
      if (!configuredFrom) throw new RetellApiError("Twilio sender is not configured.", 503);
      let configuredFromE164: string;
      try {
        configuredFromE164 = normalizeNorthAmericanPhone(configuredFrom);
      } catch {
        throw new RetellApiError("Configured Twilio sender is not a valid North American phone number.", 503);
      }
      if (configuredFromE164 !== normalizeNorthAmericanPhone(expectedFromInput)) {
        throw new RetellApiError("Configured Twilio sender does not match expected_from.", 409);
      }
    }

    const shouldSend = await prepareRetellCallContact(callId, callerPhone);

    if (!shouldSend) return Response.json({ ok: true, sms: { sent: false, reason: "already_sent" } });

    const link = new URL("https://book.tuinailspa.ca/verify-caller");
    link.searchParams.set("call_id", callId);
    link.searchParams.set("phone", callerPhone);
    link.searchParams.set("lang", language);
    const message = await sendSms(callerPhone, smsCopy[language](link.toString()));

    return Response.json({ ok: true, sms: { sent: true, ...message } });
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
