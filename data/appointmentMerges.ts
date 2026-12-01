import { and, asc, eq, or } from "drizzle-orm";
import { appointmentBillMerges, REPORT_USER_ID, reportsDb } from "@/data/reports-db";

export type AppointmentMergeContext =
  | { role: "secondary"; primaryBookingId: string; combinedSquareOrderId: string | null }
  | { role: "primary"; primaryBookingId: string; secondaryBookingIds: string[]; guestCount: number; combinedSquareOrderId: string | null };

export async function getAppointmentMergeContext(bookingId: string): Promise<AppointmentMergeContext | null> {
  if (!bookingId) return null;
  const rows = await reportsDb.select({
    primaryBookingId: appointmentBillMerges.primaryBookingId,
    secondaryBookingId: appointmentBillMerges.secondaryBookingId,
    primaryGuestCount: appointmentBillMerges.primaryGuestCount,
    secondaryGuestCount: appointmentBillMerges.secondaryGuestCount,
    combinedSquareOrderId: appointmentBillMerges.combinedSquareOrderId,
  }).from(appointmentBillMerges).where(and(
    eq(appointmentBillMerges.userId, REPORT_USER_ID),
    or(eq(appointmentBillMerges.primaryBookingId, bookingId), eq(appointmentBillMerges.secondaryBookingId, bookingId)),
  )).orderBy(asc(appointmentBillMerges.createdAt), asc(appointmentBillMerges.secondaryBookingId));

  const parent = rows.find((row) => row.secondaryBookingId === bookingId);
  if (parent) return { role: "secondary", primaryBookingId: parent.primaryBookingId, combinedSquareOrderId: parent.combinedSquareOrderId };
  const children = rows.filter((row) => row.primaryBookingId === bookingId);
  if (children.length === 0) return null;
  const primaryGuestCount = Math.max(1, children[0].primaryGuestCount);
  return {
    role: "primary",
    primaryBookingId: bookingId,
    secondaryBookingIds: children.map((row) => row.secondaryBookingId),
    guestCount: primaryGuestCount + children.reduce((sum, row) => sum + Math.max(1, row.secondaryGuestCount), 0),
    combinedSquareOrderId: children.find((row) => row.combinedSquareOrderId)?.combinedSquareOrderId ?? null,
  };
}

export function matchesMergedBookingIds(expected: string[], value: unknown) {
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === "string")) return false;
  return expected.length === value.length && expected.every((id) => value.includes(id));
}
