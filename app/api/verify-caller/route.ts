import { getPendingRetellCallContact, saveVerifiedRetellCallContact } from "@/data/retellCallContacts";
import {
  assertRetellCallerVerificationToken,
  errorResponse,
  findOrCreateSquareCustomer,
  normalizeNorthAmericanPhone,
  parseRetellJson,
  readCallId,
  readLanguage,
  readCustomerName,
  readText,
  requireSquareLocation,
} from "@/lib/retell-nail";

export async function POST(request: Request) {
  try {
    const body = await parseRetellJson(request);
    const callId = readCallId(body.call_id)!;
    const customerName = readCustomerName(body.customer_name)!;
    const callerPhone = normalizeNorthAmericanPhone(readText(body.caller_phone, "caller_phone", 50)!);
    const language = readLanguage(body.language);
    const verificationToken = readText(body.verification_token, "verification_token", 1024)!;

    assertRetellCallerVerificationToken(verificationToken, { callId, callerPhone });
    await getPendingRetellCallContact(callId, callerPhone);

    const saved = await saveVerifiedRetellCallContact(callId, customerName, callerPhone);
    const locationId = requireSquareLocation();
    const customer = await findOrCreateSquareCustomer(
      customerName,
      callerPhone,
      `Caller verified for Tui Nail Spa booking at ${locationId}.`,
    );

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
