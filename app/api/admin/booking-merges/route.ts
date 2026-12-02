import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { calculateBill, MAX_BILL_GUESTS, parseBillInput, type BillInput } from "@/data/billing";
import { assertSquareOrderMatchesBill, buildSquareOrder, loadLiveVariations } from "@/data/squareOrder";
import { isVerifiedOwner, verifyAdminSession } from "@/data/teamAccess";
import { appointmentBillMerges, REPORT_USER_ID, reportsDb, serviceRevenueReports } from "@/data/reports-db";
import { SQUARE_API_VERSION } from "@/data/squareConfig";
import { torontoDate } from "@/data/squareCheckoutSync";

const NO_STORE = { "Cache-Control": "no-store" };
const BOOKING_ID = /^[A-Za-z0-9_-]{1,100}$/;
const INACTIVE_STATUSES = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "COMPLETED", "NO_SHOW"]);
const squareBaseUrl = process.env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com/v2" : "https://connect.squareup.com/v2";

type SquareBooking = { id?: string; start_at?: string; status?: string; seller_note?: string };
type SquareOrder = { id: string; location_id?: string; state?: string; version?: number; reference_id?: string; note?: string; metadata?: Record<string, string>; total_paid_money?: { amount?: number }; tenders?: { id?: string }[]; fulfillments?: { uid?: string; state?: string }[] };
type MergeRow = { primaryBookingId: string; secondaryBookingId: string; primaryGuestCount: number; secondaryGuestCount: number; combinedSquareOrderId: string | null };
type MergeBillPayload = { bill: BillInput; technicians: string[]; guestNames: string[]; customerName: string };

class SquareOrderError extends Error {
  constructor(message: string, readonly status = 502, readonly squareError?: { code?: string; detail?: string; locationId: string }) { super(message); }
}

function squareUrl() {
  return process.env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com/v2" : "https://connect.squareup.com/v2";
}

async function squareRequest<T>(path: string, method: "GET" | "POST" | "PUT" = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${squareUrl()}${path}`, {
    method,
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`, "Square-Version": SQUARE_API_VERSION, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const apiErrors: Array<{ category?: string; code?: string; field?: string; detail?: string }> = Array.isArray(result?.errors) ? result.errors.map((entry: {
      category?: unknown;
      code?: unknown;
      detail?: unknown;
      field?: unknown;
    }) => ({
      category: typeof entry.category === "string" ? entry.category : undefined,
      code: typeof entry.code === "string" ? entry.code : undefined,
      field: typeof entry.field === "string" ? entry.field : undefined,
      detail: typeof entry.detail === "string" ? entry.detail : undefined,
    })).filter((entry: { category?: string; code?: string; field?: string; detail?: string }) => Object.values(entry).some(Boolean)) : [];
    const detail = apiErrors.map((entry) => [entry.code, entry.category, entry.field, entry.detail].filter(Boolean).join(" ")).join("; ");
    const firstError = apiErrors[0];
    const locationId = process.env.SQUARE_LOCATION_ID ?? "not configured";
    if (method === "POST" && path === "/orders") {
      console.error("[square-merge] Square rejected merged order creation:", JSON.stringify({ status: response.status, errors: apiErrors, locationId }));
    }
    throw new SquareOrderError(detail || `Square returned HTTP ${response.status}.`, response.status, firstError ? { code: firstError.code, detail: firstError.detail, locationId } : undefined);
  }
  return result as T;
}

function parseMergeBillPayload(input: Record<string, unknown>, expectedGuests: number): { value: MergeBillPayload } | { error: string } {
  const parsed = parseBillInput(input);
  if ("error" in parsed) return parsed;
  if (parsed.value.selections.length !== expectedGuests) return { error: "The bill selections do not match the appointments being merged. Refresh and try again." };
  const technicians = input.technicians;
  const guestNames = input.guestNames;
  if (!Array.isArray(technicians) || technicians.length !== expectedGuests || !technicians.every((value) => typeof value === "string") || !Array.isArray(guestNames) || guestNames.length !== expectedGuests || !guestNames.every((value) => typeof value === "string")) {
    return { error: "Technician and guest assignments must match the merged appointments." };
  }
  return { value: {
    bill: parsed.value,
    technicians: technicians.map((value) => value.trim().slice(0, 60) || "Unassigned"),
    guestNames: guestNames.map((value) => value.trim().slice(0, 100) || "Guest"),
    customerName: typeof input.customerName === "string" ? input.customerName.trim().slice(0, 100) : "",
  } };
}

async function searchAppointmentOrders(bookingIds: string[]) {
  const orders: SquareOrder[] = [];
  let cursor: string | undefined;
  const query = {
    location_ids: [process.env.SQUARE_LOCATION_ID],
    limit: 500,
    query: { filter: {
      state_filter: { states: ["OPEN", "COMPLETED"] },
      date_time_filter: { created_at: { start_at: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(), end_at: new Date().toISOString() } },
    } },
    ...(cursor ? { cursor } : {}),
  };
  do {
    const page = await squareRequest<{ orders?: SquareOrder[]; cursor?: string }>("/orders/search", "POST", { ...query, ...(cursor ? { cursor } : {}) });
    orders.push(...(page.orders ?? []));
    cursor = page.cursor;
  } while (cursor);
  const matches = (order: SquareOrder, bookingId: string) => order.reference_id === bookingId.slice(-40)
    || order.metadata?.booking_id === bookingId
    || Boolean(order.note?.includes(`Booking ${bookingId}`));
  return orders.filter((order) => bookingIds.some((bookingId) => matches(order, bookingId)));
}

async function fetchSquareOrder(orderId: string) {
  const result = await squareRequest<{ order?: SquareOrder & Record<string, unknown> }>(`/orders/${encodeURIComponent(orderId)}`);
  if (!result.order?.id) throw new SquareOrderError(`Square order ${orderId} could not be retrieved.`);
  return result.order;
}

async function completedPaymentOrderIds(orderIds: string[]) {
  const pending = new Set(orderIds);
  const completed = new Set<string>();
  if (pending.size === 0) return completed;
  const beginTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const endTime = new Date().toISOString();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ location_id: process.env.SQUARE_LOCATION_ID!, begin_time: beginTime, end_time: endTime, sort_order: "DESC", limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await squareRequest<{ payments?: { order_id?: string; status?: string }[]; cursor?: string }>(`/payments?${query}`);
    for (const payment of page.payments ?? []) if (payment.order_id && pending.has(payment.order_id) && payment.status === "COMPLETED") completed.add(payment.order_id);
    if (completed.size === pending.size) break;
    cursor = page.cursor;
  } while (cursor);
  return completed;
}

async function hasCompletedPayment(orderId: string) {
  return (await completedPaymentOrderIds([orderId])).has(orderId);
}

async function cancelOpenSquareOrder(orderId: string) {
  const order = await fetchSquareOrder(orderId);
  if (order.location_id && order.location_id !== process.env.SQUARE_LOCATION_ID) throw new SquareOrderError("The Square order belongs to a different location and was not changed.", 409);
  if ((order.total_paid_money?.amount ?? 0) > 0 || (order.tenders?.length ?? 0) > 0 || await hasCompletedPayment(orderId)) throw new SquareOrderError("An appointment already has a Square payment. It cannot be merged without risking a duplicate charge.", 409);
  if (order.state === "CANCELED") return;
  if (order.state !== "OPEN") throw new SquareOrderError("An appointment already has a completed Square order. It cannot be merged without risking a duplicate charge.", 409);
  if (typeof order.version !== "number") throw new SquareOrderError("Square did not return the order version required to cancel it.");
  const idempotencyKey = createHash("sha256").update(`tui-merge-cancel:${orderId}:${order.version}`).digest("hex").slice(0, 45);
  const fulfillments = (order.fulfillments ?? []).map((fulfillment) => ({
    ...fulfillment,
    state: fulfillment.state === "COMPLETED" || fulfillment.state === "FAILED" ? fulfillment.state : "CANCELED",
  }));
  await squareRequest(`/orders/${encodeURIComponent(orderId)}`, "PUT", { idempotency_key: idempotencyKey, order: { version: order.version, fulfillments, state: "CANCELED" } });
}

async function createOpenMergedOrder(primaryBookingId: string, secondaryBookingIds: string[], payload: MergeBillPayload, operationId: string) {
  if (!process.env.SQUARE_LOCATION_ID) throw new SquareOrderError("Square location is not configured.", 503);
  const bill = calculateBill(payload.bill);
  if (bill.grandTotalCents <= 0) throw new SquareOrderError("The merged bill total must be greater than $0.00.", 400);
  const metadata: Record<string, string> = {
    booking_id: primaryBookingId,
    tui_merged_order: "true",
  };
  const orderInput = buildSquareOrder(bill, await loadLiveVariations(), {
    locationId: process.env.SQUARE_LOCATION_ID,
    referenceId: primaryBookingId.slice(-40),
    includeTipAsServiceCharge: false,
    metadata,
    technicians: payload.technicians,
    customerName: payload.customerName,
  });
  const idempotencyKey = createHash("sha256").update(JSON.stringify({ operationId, primaryBookingId, secondaryBookingIds: [...secondaryBookingIds].sort(), bill: payload.bill, technicians: payload.technicians, guestNames: payload.guestNames, customerName: payload.customerName })).digest("hex").slice(0, 45);
  const result = await squareRequest<{ order?: Record<string, unknown> & { id?: string } }>("/orders", "POST", {
    idempotency_key: idempotencyKey,
    order: {
      ...orderInput,
      state: "OPEN",
    },
  });
  const order = result.order;
  if (!order || typeof order.id !== "string") throw new SquareOrderError("Square did not return a valid merged order.");
  try {
    assertSquareOrderMatchesBill(order, bill, false);
  } catch (error) {
    await cancelOpenSquareOrder(order.id).catch((cleanupError) => console.error("[square-merge] Could not cancel an order with mismatched totals:", cleanupError instanceof Error ? cleanupError.message : cleanupError));
    throw error;
  }
  return order.id;
}

async function replaceMergedSquareOrder(primaryBookingId: string, appointmentIds: string[], oldOrderId: string | null, payload: MergeBillPayload, operationId: string) {
  const existingOrders = await searchAppointmentOrders(appointmentIds);
  const orderIds = new Set(existingOrders.map((order) => order.id));
  if (oldOrderId) orderIds.add(oldOrderId);
  const candidates = await Promise.all([...orderIds].map(fetchSquareOrder));
  const completedPayments = await completedPaymentOrderIds(candidates.map((order) => order.id));
  if (candidates.some((order) => (order.total_paid_money?.amount ?? 0) > 0 || (order.tenders?.length ?? 0) > 0 || completedPayments.has(order.id) || (order.state !== "OPEN" && order.state !== "CANCELED"))) {
    throw new SquareOrderError("An appointment already has a Square payment. It cannot be merged without risking a duplicate charge.", 409);
  }
  const newOrderId = await createOpenMergedOrder(primaryBookingId, appointmentIds.filter((id) => id !== primaryBookingId), payload, operationId);
  try {
    for (const order of candidates) if (order.state === "OPEN") await cancelOpenSquareOrder(order.id);
    return newOrderId;
  } catch (error) {
    await cancelOpenSquareOrder(newOrderId).catch((cleanupError) => console.error("[square-merge] Could not cancel replacement order after cleanup failed:", cleanupError instanceof Error ? cleanupError.message : cleanupError));
    throw error;
  }
}

function responseError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

function parseBookingId(value: unknown) {
  return typeof value === "string" && BOOKING_ID.test(value.trim()) ? value.trim() : "";
}

async function getMergeRows(): Promise<MergeRow[]> {
  const rows = await reportsDb.select({ primaryBookingId: appointmentBillMerges.primaryBookingId, secondaryBookingId: appointmentBillMerges.secondaryBookingId, primaryGuestCount: appointmentBillMerges.primaryGuestCount, secondaryGuestCount: appointmentBillMerges.secondaryGuestCount, combinedSquareOrderId: appointmentBillMerges.combinedSquareOrderId })
    .from(appointmentBillMerges)
    .where(eq(appointmentBillMerges.userId, REPORT_USER_ID))
    .orderBy(asc(appointmentBillMerges.createdAt), asc(appointmentBillMerges.secondaryBookingId));
  return rows;
}

async function fetchSquareBooking(bookingId: string) {
  const response = await fetch(`${squareBaseUrl}/bookings/${encodeURIComponent(bookingId)}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
    headers: { Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`, "Square-Version": SQUARE_API_VERSION },
  });
  const result = await response.json().catch(() => ({}));
  const booking = result?.booking as SquareBooking | undefined;
  if (!response.ok || !booking?.start_at) {
    const detail = Array.isArray(result?.errors) ? result.errors.map((entry: { detail?: string }) => entry.detail).filter(Boolean).join("; ") : "";
    throw new Error(detail || `Square appointment ${bookingId} could not be verified.`);
  }
  const group = booking.seller_note?.match(/Booking request ([^,]+), guest (\d+)\/(\d+)/);
  const guestCount = group ? Number(group[3]) : 1;
  if (!Number.isInteger(guestCount) || guestCount < 1 || guestCount > MAX_BILL_GUESTS) throw new Error("This appointment group exceeds the supported bill size.");
  return { booking, guestCount, businessDate: torontoDate(new Date(booking.start_at)) };
}

async function hasCheckout(bookingIds: string[]) {
  if (bookingIds.length === 0) return false;
  const [record] = await reportsDb.select({ id: serviceRevenueReports.id }).from(serviceRevenueReports).where(and(
    eq(serviceRevenueReports.userId, REPORT_USER_ID),
    inArray(serviceRevenueReports.bookingId, bookingIds),
  )).limit(1);
  return Boolean(record);
}

export async function GET(request: Request) {
  if (!await verifyAdminSession(request)) return responseError("Admin authentication required.", 401);
  try {
    return NextResponse.json({ merges: await getMergeRows() }, { headers: NO_STORE });
  } catch {
    return responseError("Appointment merge storage is temporarily unavailable.", 503);
  }
}

export async function POST(request: Request) {
  if (!await isVerifiedOwner(request)) return responseError("Owner access required.", 403);
  if (!process.env.SQUARE_ACCESS_TOKEN || !process.env.SQUARE_LOCATION_ID) return responseError("Square is not configured.", 503);
  let body: unknown;
  try { body = await request.json(); } catch { return responseError("Invalid merge request.", 400); }
  if (!body || typeof body !== "object") return responseError("Invalid merge request.", 400);
  const input = body as Record<string, unknown>;
  const operationId = typeof input.mergeRequestId === "string" && input.mergeRequestId.length <= 100 ? input.mergeRequestId : randomUUID();
  const primaryBookingId = parseBookingId(input.primaryBookingId);
  const secondaryBookingIds = Array.isArray(input.secondaryBookingIds) ? input.secondaryBookingIds.map(parseBookingId) : [];
  if (!primaryBookingId || secondaryBookingIds.length < 1 || secondaryBookingIds.length > MAX_BILL_GUESTS - 1 || secondaryBookingIds.some((id) => !id) || new Set(secondaryBookingIds).size !== secondaryBookingIds.length || secondaryBookingIds.includes(primaryBookingId)) {
    return responseError("Choose one or more distinct appointments to add to this bill.", 400);
  }

  let createdOrderId: string | null = null;
  try {
    const existing = await getMergeRows();
    if (existing.some((row) => row.secondaryBookingId === primaryBookingId)) return responseError("This appointment is already merged into another bill.", 409);
    if (secondaryBookingIds.some((id) => existing.some((row) => row.primaryBookingId === id || row.secondaryBookingId === id))) {
      return responseError("An appointment can only belong to one merged bill. Unmerge it first.", 409);
    }
    const currentChildren = existing.filter((row) => row.primaryBookingId === primaryBookingId).map((row) => row.secondaryBookingId);
    if (currentChildren.some((id) => secondaryBookingIds.includes(id))) return responseError("One or more appointments are already part of this bill.", 409);
    const appointmentIds = [...new Set([primaryBookingId, ...currentChildren, ...secondaryBookingIds])];
    if (await hasCheckout(appointmentIds)) return responseError("Paid appointments cannot be merged.", 409);

    const allAppointments = await Promise.all(appointmentIds.map(fetchSquareBooking));
    const dates = new Set(allAppointments.map((item) => item.businessDate));
    if (dates.size !== 1) return responseError("Appointments can only be merged when they are on the same business day.", 400);
    if (allAppointments.some(({ booking }) => INACTIVE_STATUSES.has(booking.status ?? "") || booking.seller_note?.includes("[TUI_STATUS:CHECKED_OUT]"))) {
      return responseError("Canceled or checked-out appointments cannot be merged.", 409);
    }
    const guestCount = allAppointments.reduce((sum, item) => sum + item.guestCount, 0);
    if (guestCount > MAX_BILL_GUESTS) return responseError(`A bill can contain at most ${MAX_BILL_GUESTS} guests.`, 400);
    const payload = parseMergeBillPayload(input, guestCount);
    if ("error" in payload) return responseError(payload.error, 400);

    const primaryGuestCount = allAppointments.find((item) => item.booking.id === primaryBookingId)?.guestCount ?? 1;
    const guestCountById = new Map(allAppointments.map((item) => [item.booking.id, item.guestCount]));
    const priorOrderId = existing.find((row) => row.primaryBookingId === primaryBookingId)?.combinedSquareOrderId ?? null;
    createdOrderId = await replaceMergedSquareOrder(primaryBookingId, appointmentIds, priorOrderId, payload.value, operationId);
    try {
      await reportsDb.transaction(async (tx) => {
        if (currentChildren.length > 0) {
          await tx.update(appointmentBillMerges).set({ combinedSquareOrderId: createdOrderId }).where(and(
            eq(appointmentBillMerges.userId, REPORT_USER_ID),
            eq(appointmentBillMerges.primaryBookingId, primaryBookingId),
          ));
        }
        await tx.insert(appointmentBillMerges).values(secondaryBookingIds.map((secondaryBookingId) => ({
          id: randomUUID(),
          userId: REPORT_USER_ID,
          primaryBookingId,
          secondaryBookingId,
          primaryGuestCount,
          secondaryGuestCount: guestCountById.get(secondaryBookingId) ?? 1,
          combinedSquareOrderId: createdOrderId,
        })));
      });
    } catch (error) {
      await cancelOpenSquareOrder(createdOrderId).catch((cleanupError) => console.error("[square-merge] Could not cancel unpersisted order:", cleanupError instanceof Error ? cleanupError.message : cleanupError));
      throw error;
    }
    return NextResponse.json({ merges: await getMergeRows(), squareOrderId: createdOrderId, locationId: process.env.SQUARE_LOCATION_ID }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof Error && /unique|duplicate/i.test(error.message)) return responseError("One or more appointments were just merged into another bill. Refresh and try again.", 409);
    const status = error instanceof SquareOrderError ? error.status : 502;
    if (error instanceof SquareOrderError && error.squareError) return NextResponse.json({ error: error.message, squareError: error.squareError }, { status, headers: NO_STORE });
    return responseError(error instanceof Error ? error.message : "Could not merge these appointments.", status);
  }
}

export async function DELETE(request: Request) {
  if (!await isVerifiedOwner(request)) return responseError("Owner access required.", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return responseError("Invalid unmerge request.", 400); }
  if (!body || typeof body !== "object") return responseError("Invalid unmerge request.", 400);
  const input = body as Record<string, unknown>;
  const operationId = typeof input.mergeRequestId === "string" && input.mergeRequestId.length <= 100 ? input.mergeRequestId : randomUUID();
  const primaryBookingId = parseBookingId(input.primaryBookingId);
  const secondaryBookingId = parseBookingId(input.secondaryBookingId);
  const unmergeAll = input.unmergeAll === true;
  if (!primaryBookingId || (!unmergeAll && (!secondaryBookingId || primaryBookingId === secondaryBookingId))) return responseError("Choose a valid appointment to unmerge.", 400);
  let replacementOrderId: string | null = null;
  try {
    const groupRows = await reportsDb.select().from(appointmentBillMerges).where(and(
      eq(appointmentBillMerges.userId, REPORT_USER_ID),
      eq(appointmentBillMerges.primaryBookingId, primaryBookingId),
    )).orderBy(asc(appointmentBillMerges.createdAt), asc(appointmentBillMerges.secondaryBookingId));
    if (groupRows.length === 0) return responseError("This bill has no merged appointments.", 404);

    if (unmergeAll) {
      const bookingIds = [primaryBookingId, ...groupRows.map((row) => row.secondaryBookingId)];
      if (await hasCheckout(bookingIds)) return responseError("A paid bill cannot be unmerged.", 409);
      const orderIds = Array.from(new Set(groupRows.map((row) => row.combinedSquareOrderId).filter((id): id is string => Boolean(id))));
      if (orderIds.length > 0 && (!process.env.SQUARE_ACCESS_TOKEN || !process.env.SQUARE_LOCATION_ID)) return responseError("Square is not configured.", 503);
      for (const orderId of orderIds) await cancelOpenSquareOrder(orderId);
      await reportsDb.transaction(async (tx) => {
        await tx.delete(appointmentBillMerges).where(and(
          eq(appointmentBillMerges.userId, REPORT_USER_ID),
          eq(appointmentBillMerges.primaryBookingId, primaryBookingId),
        ));
      });
      return NextResponse.json({ merges: await getMergeRows() }, { headers: NO_STORE });
    }

    const relation = and(
      eq(appointmentBillMerges.userId, REPORT_USER_ID),
      eq(appointmentBillMerges.primaryBookingId, primaryBookingId),
      eq(appointmentBillMerges.secondaryBookingId, secondaryBookingId),
    );
    const currentRow = groupRows.find((row) => row.secondaryBookingId === secondaryBookingId);
    if (!currentRow) return responseError("This appointment is not part of that bill.", 404);
    if (await hasCheckout([primaryBookingId, secondaryBookingId])) return responseError("A paid bill cannot be unmerged.", 409);

    const remainingRows = groupRows.filter((row) => row.secondaryBookingId !== secondaryBookingId);
    const oldOrderId = groupRows.find((row) => row.combinedSquareOrderId)?.combinedSquareOrderId ?? null;
    const remainingGuestCount = remainingRows.length > 0
      ? Math.max(1, remainingRows[0].primaryGuestCount) + remainingRows.reduce((sum, row) => sum + Math.max(1, row.secondaryGuestCount), 0)
      : 0;
    if (remainingRows.length > 0) {
      if (!process.env.SQUARE_LOCATION_ID) return responseError("Square is not configured.", 503);
      const payload = parseMergeBillPayload(input, remainingGuestCount);
      if ("error" in payload) return responseError(payload.error, 400);
      replacementOrderId = await createOpenMergedOrder(primaryBookingId, remainingRows.map((row) => row.secondaryBookingId), payload.value, operationId);
    }

    try {
      if (oldOrderId) await cancelOpenSquareOrder(oldOrderId);
      await reportsDb.transaction(async (tx) => {
        await tx.delete(appointmentBillMerges).where(relation);
        if (remainingRows.length > 0) {
          await tx.update(appointmentBillMerges).set({ combinedSquareOrderId: replacementOrderId }).where(and(
            eq(appointmentBillMerges.userId, REPORT_USER_ID),
            eq(appointmentBillMerges.primaryBookingId, primaryBookingId),
          ));
        }
      });
    } catch (error) {
      if (replacementOrderId) await cancelOpenSquareOrder(replacementOrderId).catch((cleanupError) => console.error("[square-merge] Could not cancel replacement order after unmerge failure:", cleanupError instanceof Error ? cleanupError.message : cleanupError));
      throw error;
    }
    return NextResponse.json({ merges: await getMergeRows(), squareOrderId: replacementOrderId }, { headers: NO_STORE });
  } catch (error) {
    const status = error instanceof SquareOrderError ? error.status : 503;
    if (error instanceof SquareOrderError && error.squareError) return NextResponse.json({ error: error.message, squareError: error.squareError }, { status, headers: NO_STORE });
    return responseError(error instanceof Error ? error.message : "Could not unmerge this appointment.", status);
  }
}
