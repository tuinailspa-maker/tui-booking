import { saveRetellCallback } from "@/data/retellCallbacks";
import { errorResponse, authorizeRetell, normalizeNorthAmericanPhone, parseRetellJson, readLanguage, readText } from "@/lib/retell-nail";

export async function POST(request: Request) {
  if (!authorizeRetell(request)) return Response.json({ ok: false, error: "Unauthorized webhook request." }, { status: 401 });
  try {
    const body = await parseRetellJson(request);
    const callerName = readText(body.caller_name, "caller_name", 120)!;
    const callerPhone = normalizeNorthAmericanPhone(readText(body.caller_phone, "caller_phone", 50)!);
    const reason = readText(body.reason, "reason", 1000)!;
    const language = readLanguage(body.language);
    const callback = await saveRetellCallback({ callerName, callerPhone, reason, language });
    return Response.json({ ok: true, callback_id: callback.id, created_at: callback.createdAt }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
