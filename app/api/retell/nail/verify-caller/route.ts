import { getPendingRetellCallContact, saveVerifiedRetellCallContact } from "@/data/retellCallContacts";
import { errorResponse, findOrCreateSquareCustomer, normalizeNorthAmericanPhone, parseRetellJson, readCallId, readCustomerName, readLanguage, readText, requireSquareLocation, retellAuthError } from "@/lib/retell-nail";

export async function POST(request: Request) {
  const authError = await retellAuthError(request);
  if (authError) return authError;
  try {
    const body = await parseRetellJson(request);
    const callId = readCallId(body.call_id)!;
    const customerName = readCustomerName(body.customer_name)!;
    const customerPhone = normalizeNorthAmericanPhone(readText(body.customer_phone, "customer_phone", 50)!);
    const language = readLanguage(body.language);

    await getPendingRetellCallContact(callId, customerPhone);
    const saved = await saveVerifiedRetellCallContact(callId, customerName, customerPhone);
    const locationId = requireSquareLocation();
    const customer = await findOrCreateSquareCustomer(
      customerName,
      customerPhone,
      `Caller verified for Tui Nail Spa booking at ${locationId}.`,
    );

    return Response.json({ ok: true, customer_id: customer.id, customer_name: saved.customerName, customer_phone: saved.customerPhone, language });
  } catch (error) {
    return errorResponse(error);
  }
}
