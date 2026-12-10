import { createHash, timingSafeEqual } from "node:crypto";
import { parseFreshaEmail } from "@/data/freshaEmailParser";
import { createFreshaSquareBooking } from "@/data/freshaSquare";
import { claimFreshaEvent, markFreshaEventFailed, markFreshaEventProcessed } from "@/data/freshaWebhookStore";

const MAX_BODY_BYTES = 1_000_000;

type EmailPayload = { subject: string; text: string; html: string; raw: string };

function logEvent(event: string, details: Record<string, unknown>) {
  console.info(JSON.stringify({ service: "fresha-email-webhook", event, ...details }));
}

function authorized(request: Request) {
  const secret = process.env.FRESHA_WEBHOOK_SECRET?.trim();
  if (!secret) return { ok: false as const, status: 503, message: "FRESHA_WEBHOOK_SECRET is not configured." };
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const supplied = request.headers.get("x-webhook-secret")?.trim() || bearer || "";
  const expectedBytes = Buffer.from(secret);
  const suppliedBytes = Buffer.from(supplied);
  const ok = expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
  return ok ? { ok: true as const } : { ok: false as const, status: 401, message: "Invalid webhook secret." };
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function firstString(...values: unknown[]) {
  return values.map(stringValue).find((value) => value.trim().length > 0)?.trim() ?? "";
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function payloadFields(source: Record<string, unknown>) {
  const headers = objectValue(source.headers);
  return {
    subject: firstString(source.subject, headers.subject, headers.Subject, headers["x-email-subject"]),
    text: firstString(source.text, source.plain, source.body_text, source.email_text),
    html: firstString(source.html, source.body_html),
    raw: firstString(source.raw, source.email, source.body, source.content),
  };
}

async function readEmailPayload(request: Request): Promise<EmailPayload> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("multipart/form-data") || contentType.includes("application/x-www-form-urlencoded")) {
    const form = await request.formData();
    const fields = Object.fromEntries([...form.entries()].map(([key, value]) => [key, typeof value === "string" ? value : ""]));
    const values = payloadFields(fields);
    return { ...values, raw: values.raw || values.text || values.html };
  }

  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) throw new Error("Webhook payload exceeds the 1 MB limit.");
  if (contentType.includes("application/json") || raw.trimStart().startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error("Webhook JSON body is invalid.");
    }
    const source = objectValue(value);
    const nested = objectValue(source.data);
    const message = objectValue(source.email);
    const fields = { ...payloadFields(source) };
    const nestedFields = payloadFields({ ...nested, ...message });
    fields.subject ||= nestedFields.subject;
    fields.text ||= nestedFields.text;
    fields.html ||= nestedFields.html;
    fields.raw ||= nestedFields.raw;
    return { ...fields, raw: fields.raw || fields.text || fields.html || raw };
  }

  const subject = raw.match(/^subject\s*:\s*(.+)$/im)?.[1]?.trim() ?? request.headers.get("x-email-subject") ?? "";
  if (contentType.includes("text/html")) return { subject, text: "", html: raw, raw };
  const body = raw.replace(/^(?:from|to|date|subject|message-id|mime-version|content-type|content-transfer-encoding)\s*:[^\n]*(?:\n[ \t][^\n]*)*\n/gi, "").trim();
  return { subject, text: body, html: "", raw };
}

export async function GET() {
  return Response.json({ ok: true, service: "fresha-email-webhook" });
}

export async function POST(request: Request) {
  const auth = authorized(request);
  if (!auth.ok) {
    logEvent("authentication_rejected", { status: auth.status });
    return Response.json({ ok: false, error: auth.message }, { status: auth.status });
  }

  let eventKey: string | null = null;
  try {
    const email = await readEmailPayload(request);
    const parsed = parseFreshaEmail(email, process.env.SPA_TIMEZONE?.trim() || process.env.TZ?.trim() || "America/Toronto");
    const normalizedEmail = `${email.subject}\n${email.text || email.html || email.raw}`.replace(/\s+/g, " ").trim().toLowerCase();
    eventKey = parsed.bookingReference
      ? `booking:${parsed.bookingReference.toLowerCase()}`
      : `email:${createHash("sha256").update(normalizedEmail).digest("hex")}`;

    logEvent("email_received", { hasSubject: Boolean(email.subject), hasText: Boolean(email.text || email.html || email.raw) });
    logEvent("email_parsed", {
      bookingReference: parsed.bookingReference,
      technician: parsed.technician,
      startAt: parsed.startAt,
      durationMinutes: parsed.durationMinutes,
      timeZone: process.env.SPA_TIMEZONE?.trim() || process.env.TZ?.trim() || "America/Toronto",
    });

    if (!parsed.technician || !parsed.startAt || !parsed.durationMinutes) {
      logEvent("email_skipped", { eventKey, reason: "Could not identify a configured technician, valid local date/time, and duration." });
      return Response.json({ ok: true, processed: false, reason: "booking_details_unrecognized" });
    }

    const claim = await claimFreshaEvent({
      eventKey,
      bookingReference: parsed.bookingReference,
      technician: parsed.technician,
      startAt: parsed.startAt,
      durationMinutes: parsed.durationMinutes,
    });
    if (claim === "duplicate") {
      logEvent("duplicate_ignored", { eventKey });
      return Response.json({ ok: true, duplicate: true });
    }

    try {
      const squareResult = await createFreshaSquareBooking({
        eventKey,
        technician: parsed.technician,
        startAt: parsed.startAt,
        durationMinutes: parsed.durationMinutes,
        bookingReference: parsed.bookingReference,
      });
      await markFreshaEventProcessed(eventKey, squareResult.bookingId);
      logEvent(squareResult.created ? "square_booking_created" : "slot_already_occupied", {
        eventKey,
        squareBookingId: squareResult.bookingId,
        technician: parsed.technician,
        startAt: parsed.startAt,
        durationMinutes: parsed.durationMinutes,
      });
      return Response.json({ ok: true, processed: true, created: squareResult.created });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown Square booking error.";
      await markFreshaEventFailed(eventKey, message).catch((storeError) => {
        logEvent("failure_recording_failed", { eventKey, message: storeError instanceof Error ? storeError.message : "Database update failed." });
      });
      logEvent("square_booking_failed", { eventKey, message });
      return Response.json({ ok: true, processed: false, reason: "square_processing_failed" });
    }
  } catch (error) {
    logEvent("processing_failed", { eventKey, message: error instanceof Error ? error.message : "Unknown webhook processing error." });
    return Response.json({ ok: true, processed: false, reason: "processing_failed" });
  }
}
