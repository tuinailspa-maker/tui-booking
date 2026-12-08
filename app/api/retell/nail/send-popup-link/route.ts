import { sendSms } from "@/data/lateCheckin";
import { prepareRetellCallContact } from "@/data/retellCallContacts";
import { authorizeRetellConfigured, errorResponse, normalizeNorthAmericanPhone, parseJson, readCallId, readLanguage, readText, RetellApiError } from "@/lib/retell-nail";

const smsCopy = {
  en: (url: string) => `Confirm your caller details: ${url}`,
  fr: (url: string) => `Confirmez vos coordonnées : ${url}`,
  vi: (url: string) => `Xác nhận thông tin người gọi: ${url}`,
};

export async function POST(request: Request) {
  if (!process.env.RETELL_WEBHOOK_SECRET?.trim()) {
    return Response.json({ ok: false, error: "Retell SMS authentication is not configured." }, { status: 503 });
  }
  if (!authorizeRetellConfigured(request)) {
    return Response.json({ ok: false, error: "Unauthorized webhook request." }, { status: 401 });
  }

  try {
    const body = await parseJson(request);
    const callId = readCallId(body.call_id)!;
    const callerPhone = normalizeNorthAmericanPhone(readText(body.caller_phone, "caller_phone", 50)!);
    const language = readLanguage(body.language);
    const shouldSend = await prepareRetellCallContact(callId, callerPhone);

    if (shouldSend) {
      const link = new URL("https://book.tuinailspa.ca/verify-caller");
      link.searchParams.set("call_id", callId);
      link.searchParams.set("phone", callerPhone);
      await sendSms(callerPhone, smsCopy[language](link.toString()));
    }

    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof RetellApiError) return errorResponse(error);
    console.error("[v0] Caller verification SMS failed.");
    return Response.json({ ok: false, error: "Unable to send the caller verification link." }, { status: 502 });
  }
}
