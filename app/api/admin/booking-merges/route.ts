import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { MAX_BILL_GUESTS } from "@/data/billing";
import { isVerifiedOwner, verifyAdminSession } from "@/data/teamAccess";
import { appointmentBillMerges, REPORT_USER_ID, reportsDb, serviceRevenueReports } from "@/data/reports-db";
import { SQUARE_API_VERSION } from "@/data/squareConfig";
import { torontoDate } from "@/data/squareCheckoutSync";

const NO_STORE = { "Cache-Control": "no-store" };
const BOOKING_ID = /^[A-Za-z0-9_-]{1,100}$/;
const INACTIVE_STATUSES = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "COMPLETED", "NO_SHOW"]);
const squareBaseUrl = process.env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com/v2" : "https://connect.squareup.com/v2";

type SquareBooking = { id?: string; start_at?: string; status?: string; seller_note?: string };
type MergeRow = { primaryBookingId: string; secondaryBookingId: string; primaryGuestCount: number; secondaryGuestCount: number };

function responseError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

function parseBookingId(value: unknown) {
  return typeof value === "string" && BOOKING_ID.test(value.trim()) ? value.trim() : "";
}

async function getMergeRows(): Promise<MergeRow[]> {
  const rows = await reportsDb.select({ primaryBookingId: appointmentBillMerges.primaryBookingId, secondaryBookingId: appointmentBillMerges.secondaryBookingId, primaryGuestCount: appointmentBillMerges.primaryGuestCount, secondaryGuestCount: appointmentBillMerges.secondaryGuestCount })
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
  if (!process.env.SQUARE_ACCESS_TOKEN) return responseError("Square is not configured.", 503);
  let body: unknown;
  try { body = await request.json(); } catch { return responseError("Invalid merge request.", 400); }
  if (!body || typeof body !== "object") return responseError("Invalid merge request.", 400);
  const input = body as Record<string, unknown>;
  const primaryBookingId = parseBookingId(input.primaryBookingId);
  const secondaryBookingIds = Array.isArray(input.secondaryBookingIds) ? input.secondaryBookingIds.map(parseBookingId) : [];
  if (!primaryBookingId || secondaryBookingIds.length < 1 || secondaryBookingIds.length > MAX_BILL_GUESTS - 1 || secondaryBookingIds.some((id) => !id) || new Set(secondaryBookingIds).size !== secondaryBookingIds.length || secondaryBookingIds.includes(primaryBookingId)) {
    return responseError("Choose one or more distinct appointments to add to this bill.", 400);
  }

  try {
    const existing = await getMergeRows();
    if (existing.some((row) => row.secondaryBookingId === primaryBookingId)) return responseError("This appointment is already merged into another bill.", 409);
    if (secondaryBookingIds.some((id) => existing.some((row) => row.primaryBookingId === id || row.secondaryBookingId === id))) {
      return responseError("An appointment can only belong to one merged bill. Unmerge it first.", 409);
    }
    const involvedIds = [primaryBookingId, ...secondaryBookingIds];
    if (await hasCheckout(involvedIds)) return responseError("Paid appointments cannot be merged.", 409);

    const currentChildren = existing.filter((row) => row.primaryBookingId === primaryBookingId).map((row) => row.secondaryBookingId);
    if (currentChildren.some((id) => secondaryBookingIds.includes(id))) return responseError("One or more appointments are already part of this bill.", 409);
    const allAppointments = await Promise.all([...new Set([primaryBookingId, ...currentChildren, ...secondaryBookingIds])].map(fetchSquareBooking));
    const dates = new Set(allAppointments.map((item) => item.businessDate));
    if (dates.size !== 1) return responseError("Appointments can only be merged when they are on the same business day.", 400);
    if (allAppointments.some(({ booking }) => INACTIVE_STATUSES.has(booking.status ?? "") || booking.seller_note?.includes("[TUI_STATUS:CHECKED_OUT]"))) {
      return responseError("Canceled or checked-out appointments cannot be merged.", 409);
    }
    const guestCount = allAppointments.reduce((sum, item) => sum + item.guestCount, 0);
    if (guestCount > MAX_BILL_GUESTS) return responseError(`A bill can contain at most ${MAX_BILL_GUESTS} guests.`, 400);

    const primaryGuestCount = allAppointments.find((item) => item.booking.id === primaryBookingId)?.guestCount ?? 1;
    const guestCountById = new Map(allAppointments.map((item) => [item.booking.id, item.guestCount]));
    await reportsDb.transaction(async (tx) => {
      await tx.insert(appointmentBillMerges).values(secondaryBookingIds.map((secondaryBookingId) => ({
        id: randomUUID(),
        userId: REPORT_USER_ID,
        primaryBookingId,
        secondaryBookingId,
        primaryGuestCount,
        secondaryGuestCount: guestCountById.get(secondaryBookingId) ?? 1,
      })));
    });
    return NextResponse.json({ merges: await getMergeRows() }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof Error && /unique|duplicate/i.test(error.message)) return responseError("One or more appointments were just merged into another bill. Refresh and try again.", 409);
    return responseError(error instanceof Error ? error.message : "Could not merge these appointments.", 502);
  }
}

export async function DELETE(request: Request) {
  if (!await isVerifiedOwner(request)) return responseError("Owner access required.", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return responseError("Invalid unmerge request.", 400); }
  if (!body || typeof body !== "object") return responseError("Invalid unmerge request.", 400);
  const input = body as Record<string, unknown>;
  const primaryBookingId = parseBookingId(input.primaryBookingId);
  const secondaryBookingId = parseBookingId(input.secondaryBookingId);
  if (!primaryBookingId || !secondaryBookingId || primaryBookingId === secondaryBookingId) return responseError("Choose a valid appointment to unmerge.", 400);
  try {
    const relation = and(
      eq(appointmentBillMerges.userId, REPORT_USER_ID),
      eq(appointmentBillMerges.primaryBookingId, primaryBookingId),
      eq(appointmentBillMerges.secondaryBookingId, secondaryBookingId),
    );
    const [existing] = await reportsDb.select({ id: appointmentBillMerges.id }).from(appointmentBillMerges).where(relation).limit(1);
    if (!existing) return responseError("This appointment is not part of that bill.", 404);
    if (await hasCheckout([primaryBookingId, secondaryBookingId])) return responseError("A paid bill cannot be unmerged.", 409);
    await reportsDb.delete(appointmentBillMerges).where(relation);
    return NextResponse.json({ merges: await getMergeRows() }, { headers: NO_STORE });
  } catch {
    return responseError("Could not unmerge this appointment.", 503);
  }
}
