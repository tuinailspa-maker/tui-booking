import { getPendingRetellCallContact, saveVerifiedRetellCallContact } from "@/data/retellCallContacts";
import {
  assertRetellCallerVerificationToken,
  errorResponse,
  findOrCreateSquareCustomer,
  normalizeNorthAmericanPhone,
  parseRetellJson,
  readCallId,
  readLanguage,
  readText,
  requireSquareLocation,
} from "@/lib/retell-nail";

export async function POST(request: Request) {
  try {
    const body = await parseRetellJson(request);
    const callId = readCallId(body.call_id)!;
    const customerName = readText(body.customer_name, "customer_name", 120)!;
    const callerPhone = normalizeNorthAmericanPhone(readText(body.caller_phone, "caller_phone", 50)!);
    const language = readLanguage(body.language);
    const verificationToken = readText(body.verification_token, "verification_token", 1024)!;

    assertRetellCallerVerificationToken(verificationToken, { callId, callerPhone });
    await getPendingRetellCallContact(callId, callerPhone);

    const locationId = requireSquareLocation();
    const customer = await findOrCreateSquareCustomer(
      customerName,
      callerPhone,
      `Caller verified for Tui Nail Spa booking at ${locationId}.`,
    );
    const saved = await saveVerifiedRetellCallContact(callId, customerName, callerPhone);

    return Response.json({
      ok: true,
      customer_id: customer.id,
      customer_name: saved.customerName,
      customer_phone: saved.customerPhone,
      language,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
