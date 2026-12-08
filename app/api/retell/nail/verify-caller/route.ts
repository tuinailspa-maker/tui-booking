import { saveVerifiedRetellCallContact } from "@/data/retellCallContacts";
import { errorResponse, normalizeNorthAmericanPhone, parseJson, readCallId, readText } from "@/lib/retell-nail";

export async function POST(request: Request) {
  try {
    const body = await parseJson(request);
    const callId = readCallId(body.call_id)!;
    const customerName = readText(body.customer_name, "customer_name", 120)!;
    const customerPhone = normalizeNorthAmericanPhone(readText(body.customer_phone, "customer_phone", 50)!);
    const saved = await saveVerifiedRetellCallContact(callId, customerName, customerPhone);

    return Response.json({ ok: true, customer_name: saved.customerName, customer_phone: saved.customerPhone });
  } catch (error) {
    return errorResponse(error);
  }
}
