import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, eq, gte, lte, or, sql } from "drizzle-orm";
import { splitReportByTechnician } from "@/data/technicianSplit";
import { isVerifiedOwner, verifyAdminSession } from "@/data/teamAccess";
import { REPORT_USER_ID, reportsDb, serviceRevenueReports } from "@/data/reports-db";
import { getAppointmentMergeContext, matchesMergedBookingIds } from "@/data/appointmentMerges";
import { ADMIN_LOCATION_ID, bookingSourceForCheckout } from "@/data/squareCheckoutSync";
import { getStaffRoster } from "@/data/squareStaff";
import { normalizeReportServices, type ReportModifier, type ReportServiceLine } from "@/data/reportServices";

function isDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function getMontrealDate(date: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

type ReportService = ReportServiceLine;

function parseReportServices(value: unknown): ReportService[] | null {
  if (!Array.isArray(value) || value.length > 50) return null;
  const services: ReportService[] = [];
  for (const rawService of value) {
    if (!rawService || typeof rawService !== "object") return null;
    const service = rawService as Record<string, unknown>;
    const name = typeof service.name === "string" ? service.name.trim().slice(0, 180) : "";
    const amount = service.amount;
    const durationMinutes = service.durationMinutes;
    if (!name || typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 100_000 || (durationMinutes !== undefined && (!Number.isInteger(durationMinutes) || Number(durationMinutes) < 0 || Number(durationMinutes) > 600))) return null;
    let modifiers: ReportModifier[] | undefined;
    if (service.modifiers !== undefined) {
      if (!Array.isArray(service.modifiers) || service.modifiers.length > 20) return null;
      modifiers = [];
      for (const rawModifier of service.modifiers) {
        if (!rawModifier || typeof rawModifier !== "object") return null;
        const modifier = rawModifier as Record<string, unknown>;
        const modifierName = typeof modifier.name === "string" ? modifier.name.trim().slice(0, 180) : "";
        const modifierAmount = modifier.amount;
        const modifierDuration = modifier.durationMinutes;
        if (!modifierName || typeof modifierAmount !== "number" || !Number.isFinite(modifierAmount) || modifierAmount < 0 || modifierAmount > 100_000 || (modifierDuration !== undefined && (!Number.isInteger(modifierDuration) || Number(modifierDuration) < 0 || Number(modifierDuration) > 600))) return null;
        modifiers.push({ name: modifierName, amount: Math.round(modifierAmount * 100) / 100, ...(modifierDuration !== undefined ? { durationMinutes: Number(modifierDuration) } : {}) });
      }
    }
    if (service.technician !== undefined && typeof service.technician !== "string") return null;
    const lineTechnician = typeof service.technician === "string" ? service.technician.trim().slice(0, 100) : "";
    services.push({ name, amount: Math.round(amount * 100) / 100, ...(durationMinutes !== undefined ? { durationMinutes: Number(durationMinutes) } : {}), ...(modifiers ? { modifiers } : {}), ...(lineTechnician ? { technician: lineTechnician } : {}) });
  }
  return services;
}

export async function GET(request: Request) {
  const session = await verifyAdminSession(request);
  if (!session) return NextResponse.json({ error: "Admin authentication required." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  const url = new URL(request.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!isDate(from) || !isDate(to) || from > to) return NextResponse.json({ error: "Provide a valid date range." }, { status: 400 });
  try {
    const [records, roster] = await Promise.all([
      reportsDb.select().from(serviceRevenueReports).where(and(
        eq(serviceRevenueReports.userId, REPORT_USER_ID),
        gte(serviceRevenueReports.businessDate, from),
        lte(serviceRevenueReports.businessDate, to),
        session.role === "staff"
          ? or(
            eq(serviceRevenueReports.technician, session.name),
            sql`${serviceRevenueReports.services} @> ${JSON.stringify([{ technician: session.name }])}::jsonb`,
          )
          : undefined,
      )).orderBy(asc(serviceRevenueReports.transactedAt), asc(serviceRevenueReports.guestIndex)),
      getStaffRoster(ADMIN_LOCATION_ID),
    ]);
    const splitRecords = records
      .flatMap((record) => splitReportByTechnician({ ...record, services: normalizeReportServices(record.services) }))
      .filter((record) => session.role !== "staff" || record.technician === session.name);
    const technicians = Array.from(new Set([
      ...roster.map((member) => member.name),
      ...splitRecords.map((record) => record.technician),
    ])).filter((name) => name && name !== "Unassigned" && !/^Option\s+\d+$/i.test(name)).sort((left, right) => left.localeCompare(right));
    return NextResponse.json({ records: splitRecords, technicians, role: session.role, viewer: session.name, webhookConfigured: Boolean(process.env.GOOGLE_SHEETS_REPORTS_WEBHOOK_URL) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Reports storage is temporarily unavailable." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  if (!await isVerifiedOwner(request)) return NextResponse.json({ error: "Only the owner can record checkouts." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }); }
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid checkout report." }, { status: 400 });
  const payload = body as Record<string, unknown>;
  const bookingId = typeof payload.bookingId === "string" ? payload.bookingId.trim().slice(0, 180) : "";
  const transactionId = typeof payload.transactionId === "string" ? payload.transactionId.trim().slice(0, 180) : "";
  const paymentMethod = payload.paymentMethod;
  const guest = payload.guest;
  const squareOrderId = typeof payload.squareOrderId === "string" ? payload.squareOrderId.trim().slice(0, 180) || null : null;
  if (!bookingId || !transactionId || !guest || typeof guest !== "object" || (paymentMethod !== "Card" && paymentMethod !== "Cash")) return NextResponse.json({ error: "Missing or invalid checkout details." }, { status: 400 });
  const entry = guest as Record<string, unknown>;
  const guestIndex = entry.guestIndex;
  const guestName = typeof entry.guestName === "string" ? entry.guestName.trim().slice(0, 180) : "";
  const technician = typeof entry.technician === "string" ? entry.technician.trim().slice(0, 100) : "";
  const serviceSubtotal = entry.serviceSubtotal;
  const tipAmount = entry.tipAmount;
  const services = parseReportServices(entry.services);
  if (!Number.isInteger(guestIndex) || (guestIndex as number) < 0 || !guestName || !technician || typeof serviceSubtotal !== "number" || !Number.isFinite(serviceSubtotal) || serviceSubtotal < 0 || typeof tipAmount !== "number" || !Number.isFinite(tipAmount) || tipAmount < 0 || tipAmount > 10000 || services === null) {
    return NextResponse.json({ error: "Invalid guest transaction values." }, { status: 400 });
  }
  const discountAmount = entry.discountAmount ?? 0;
  if (typeof discountAmount !== "number" || !Number.isFinite(discountAmount) || discountAmount < 0 || discountAmount > 100000) {
    return NextResponse.json({ error: "Invalid discount amount." }, { status: 400 });
  }
  let mergeContext;
  try { mergeContext = await getAppointmentMergeContext(bookingId); }
  catch { return NextResponse.json({ error: "Could not verify merged bill status. Refresh and try again." }, { status: 503 }); }
  if (mergeContext?.role === "secondary") return NextResponse.json({ error: "This appointment is merged into another bill." }, { status: 409 });
  if (mergeContext?.role === "primary" && ((guestIndex as number) >= mergeContext.guestCount || !matchesMergedBookingIds(mergeContext.secondaryBookingIds, payload.mergedBookingIds))) {
    return NextResponse.json({ error: "This bill now includes merged appointments. Refresh the appointment and try again." }, { status: 409 });
  }
  const appointmentAtInput = typeof payload.appointmentAt === "string" ? new Date(payload.appointmentAt) : null;
  const appointmentAt = appointmentAtInput && !Number.isNaN(appointmentAtInput.getTime()) ? appointmentAtInput : null;
  const transactionDate = new Date();
  const source = await bookingSourceForCheckout([bookingId, ...(mergeContext?.role === "primary" ? mergeContext.secondaryBookingIds : [])], squareOrderId);
  const record = {
    id: createHash("sha256").update(`${bookingId}:${guestIndex}`).digest("hex"),
    userId: REPORT_USER_ID,
    bookingId,
    guestIndex: guestIndex as number,
    transactedAt: transactionDate,
    businessDate: getMontrealDate(transactionDate),
    guestName,
    technician,
    services: normalizeReportServices(services),
    serviceSubtotal: serviceSubtotal.toFixed(2),
    tipAmount: tipAmount.toFixed(2),
    paymentMethod,
    squareOrderId,
    discountAmount: discountAmount.toFixed(2),
    appointmentAt,
    source,
    updatedAt: transactionDate,
  };
  try {
    const [saved] = await reportsDb.insert(serviceRevenueReports).values(record).onConflictDoUpdate({
      target: [serviceRevenueReports.userId, serviceRevenueReports.bookingId, serviceRevenueReports.guestIndex],
      set: {
        transactedAt: record.transactedAt,
        businessDate: record.businessDate,
        guestName: record.guestName,
        technician: record.technician,
        services: record.services,
        serviceSubtotal: record.serviceSubtotal,
        tipAmount: record.tipAmount,
        paymentMethod: record.paymentMethod,
        cardBrand: null,
        cardLast4: null,
        cardEntryMethod: null,
        squareOrderId: record.squareOrderId,
        squareTipAmount: null,
        discountAmount: record.discountAmount,
        appointmentAt: record.appointmentAt,
        source: record.source,
        updatedAt: record.updatedAt,
      },
    }).returning();
    const webhookUrl = process.env.GOOGLE_SHEETS_REPORTS_WEBHOOK_URL;
    let webhookDelivered: boolean | null = null;
    if (webhookUrl) {
      try {
        const response = await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": `${bookingId}:${guestIndex}` },
          body: JSON.stringify({ event: "checkout.completed", transactionId, bookingId, squareOrderId, paymentMethod, ...entry, transactedAt: transactionDate.toISOString(), businessDate: record.businessDate }),
          signal: AbortSignal.timeout(8000),
        });
        webhookDelivered = response.ok;
      } catch { webhookDelivered = false; }
    }
    return NextResponse.json({ record: saved, webhookConfigured: Boolean(webhookUrl), webhookDelivered }, { status: 200 });
  } catch {
    return NextResponse.json({ error: "Could not save this checkout to Neon. The appointment was not marked checked out." }, { status: 503 });
  }
}
