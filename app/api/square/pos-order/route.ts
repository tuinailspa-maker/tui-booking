import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { isVerifiedOwner } from "@/data/teamAccess";
import { calculateBill, parseBillInput } from "@/data/billing";
import { SQUARE_API_VERSION } from "@/data/squareConfig";
import { getAppointmentMergeContext } from "@/data/appointmentMerges";
import { assertSquareOrderMatchesBill, buildSquareOrder, loadLiveVariations } from "@/data/squareOrder";

const NO_STORE = { "Cache-Control": "no-store" };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const jsonError = (error: string, status: number) => NextResponse.json({ error }, { status, headers: NO_STORE });

function squareBaseUrl() {
  return process.env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com/v2" : "https://connect.squareup.com/v2";
}

export async function POST(request: Request) {
  if (!await isVerifiedOwner(request)) return jsonError("Owner access required.", 401);
  if (!process.env.SQUARE_ACCESS_TOKEN || !process.env.SQUARE_LOCATION_ID) return jsonError("Square is not configured.", 503);

  const body: unknown = await request.json().catch(() => null);
  if (!isRecord(body)) return jsonError("Invalid Square POS order request.", 400);
  const bookingId = typeof body.bookingId === "string" ? body.bookingId.trim().slice(0, 100) : "";
  const customerName = typeof body.customerName === "string" ? body.customerName.trim().slice(0, 100) : "";
  const customerPhone = typeof body.customerPhone === "string" ? body.customerPhone.trim().slice(0, 30) : "";
  const idempotencyKey = typeof body.idempotencyKey === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.idempotencyKey)
    ? body.idempotencyKey
    : "";
  if (!bookingId || !idempotencyKey) return jsonError("Provide a valid booking and order request ID.", 400);

  const parsed = parseBillInput(body);
  if ("error" in parsed) return jsonError(parsed.error, 400);
  const bill = calculateBill(parsed.value);
  if (bill.grandTotalCents <= 0) return jsonError("The bill total must be greater than $0.00.", 400);

  try {
    const merge = await getAppointmentMergeContext(bookingId);
    if (merge?.role === "secondary") return jsonError("This appointment is merged into another bill.", 409);
    if (merge?.role === "primary" && parsed.value.selections.length !== merge.guestCount) {
      return jsonError("This bill now includes merged appointments. Refresh the appointment and try again.", 409);
    }

    const order = buildSquareOrder(bill, await loadLiveVariations(), {
      locationId: process.env.SQUARE_LOCATION_ID,
      referenceId: bookingId,
      includeTipAsServiceCharge: true,
      customerName,
      metadata: {
        ...(customerName ? { customer_name: customerName } : {}),
        ...(customerPhone ? { customer_phone: customerPhone } : {}),
      },
    });
    const response = await fetch(`${squareBaseUrl()}/orders`, {
      method: "POST",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
      headers: {
        Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
        "Square-Version": SQUARE_API_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        idempotency_key: createHash("sha256").update(`tui-square-pos:${idempotencyKey}`).digest("hex").slice(0, 64),
        order,
      }),
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const errors = isRecord(result) && Array.isArray(result.errors) ? result.errors : [];
      const details = errors.map((error) => isRecord(error) && typeof error.detail === "string" ? error.detail : "").filter(Boolean).join("; ");
      return jsonError(details || `Square returned HTTP ${response.status}.`, 502);
    }
    const squareOrder = isRecord(result) && isRecord(result.order) ? result.order : null;
    if (!squareOrder || typeof squareOrder.id !== "string") return jsonError("Square did not return a valid order.", 502);
    assertSquareOrderMatchesBill(squareOrder, bill, true);
    return NextResponse.json({ success: true, orderId: squareOrder.id }, { headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to send the order to Square POS.";
    return jsonError(message, 502);
  }
}
