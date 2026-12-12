import { createHash, timingSafeEqual } from "node:crypto";
import { DEFAULT_DURATION_MINUTES, parseFreshaEmail } from "@/data/freshaEmailParser";
import { containsFreshaSyncMarker } from "@/data/freshaLoopGuard";
import { cancelFreshaSquareBooking, createFreshaSquareBooking } from "@/data/freshaSquare";
import {
  claimFreshaEvent,
  getFreshaEventStatus,
  getLatestFreshaBooking,
  markFreshaEventFailed,
  markFreshaEventProcessed,
} from "@/data/freshaWebhookStore";
import type { AppointmentSnapshot, ParsedFreshaEvent } from "@/data/freshaEmailParser";

const MAX_BODY_BYTES = 1_000_000;

type EmailPayload = { subject: string; text: string; html: string; raw: string };

class WebhookPayloadError extends Error {}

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
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) throw new WebhookPayloadError("Webhook payload exceeds the 1 MB limit.");
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("multipart/form-data") || contentType.includes("application/x-www-form-urlencoded")) {
    const form = await request.formData();
    const fields = Object.fromEntries([...form.entries()].map(([key, value]) => [key, typeof value === "string" ? value : ""]));
    const values = payloadFields(fields);
    return { ...values, raw: values.raw || values.text || values.html };
  }

  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) throw new WebhookPayloadError("Webhook payload exceeds the 1 MB limit.");
  if (contentType.includes("application/json") || raw.trimStart().startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new WebhookPayloadError("Webhook JSON body is invalid.");
    }
    const source = objectValue(value);
    const nested = objectValue(source.data);
    const message = objectValue(source.email);
    const fields = payloadFields(source);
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

function usable(snapshot: AppointmentSnapshot): snapshot is AppointmentSnapshot & { technician: string; startAt: string; durationMinutes: number } {
  return Boolean(snapshot.technician && snapshot.startAt && Number.isInteger(snapshot.durationMinutes) && snapshot.durationMinutes! > 0);
}

function debugEnabled(request: Request) {
  return process.env.FRESHA_WEBHOOK_DEBUG?.trim() === "1" || request.headers.get("x-webhook-debug")?.trim() === "1";
}

function targetMissingFields(target: AppointmentSnapshot, parsed: ParsedFreshaEvent) {
  const missing: string[] = [];
  if (!target.technician) missing.push("technician");
  if (!target.startAt) {
    const found = parsed.diagnostics.foundFields;
    if (!found.includes("date")) missing.push("date");
    if (!found.includes("startTime")) missing.push("startTime");
    if (found.includes("date") && found.includes("startTime")) missing.push("startAt");
  }
  if (!Number.isInteger(target.durationMinutes) || target.durationMinutes! <= 0) missing.push("duration");
  return missing;
}

function iso(value: string | Date | null | undefined) {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function sameAppointment(left: AppointmentSnapshot, right: AppointmentSnapshot) {
  return Boolean(
    left.technician && right.technician && left.technician.toLowerCase() === right.technician.toLowerCase() &&
    left.startAt && right.startAt && Math.abs(Date.parse(left.startAt) - Date.parse(right.startAt)) < 60_000 &&
    left.durationMinutes === right.durationMinutes,
  );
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
    if (containsFreshaSyncMarker(email.subject, email.text, email.html, email.raw)) {
      logEvent("loop_guard_ignored", { source: "square_sync_marker" });
      return Response.json({ ok: true, processed: false, reason: "fresha_sync_loop_guard" });
    }

    const timeZone = process.env.SPA_TIMEZONE?.trim() || process.env.TZ?.trim() || "America/Toronto";
    const parsed = parseFreshaEmail(email, timeZone);
    if (containsFreshaSyncMarker(parsed.decodedText)) {
      logEvent("loop_guard_ignored", { source: "square_sync_marker_decoded" });
      return Response.json({ ok: true, processed: false, reason: "fresha_sync_loop_guard" });
    }
    const normalizedEmail = `${email.subject}\n${email.text || email.html || email.raw}`.replace(/\s+/g, " ").trim().toLowerCase();
    const contentHash = createHash("sha256").update(normalizedEmail).digest("hex");
    eventKey = `${parsed.bookingReference ? `booking:${parsed.bookingReference.toLowerCase()}` : "email"}:${parsed.eventType}:${contentHash}`;

    logEvent("email_received", { hasSubject: Boolean(email.subject), hasText: Boolean(email.text || email.html || email.raw) });
    logEvent("email_parsed", {
      eventType: parsed.eventType,
      event: parsed.diagnostics.event,
      bookingReference: parsed.bookingReference,
      appointment: parsed.appointment,
      oldAppointment: parsed.oldAppointment,
      source: parsed.diagnostics.source,
      candidatesTried: parsed.diagnostics.candidatesTried,
      foundFields: parsed.diagnostics.foundFields,
      missingFields: parsed.diagnostics.missingFields,
      technicianSource: parsed.diagnostics.technicianSource,
      durationSource: parsed.diagnostics.durationSource,
      eventTypeSource: parsed.diagnostics.eventTypeSource,
      timeZone,
    });

    const details = {
      eventKey,
      eventType: parsed.eventType,
      bookingReference: parsed.bookingReference,
      technician: parsed.appointment.technician,
      startAt: parsed.appointment.startAt,
      durationMinutes: parsed.appointment.durationMinutes,
      oldTechnician: parsed.oldAppointment.technician,
      oldStartAt: parsed.oldAppointment.startAt,
      oldDurationMinutes: parsed.oldAppointment.durationMinutes,
    };
    const claim = await claimFreshaEvent(details);
    if (claim === "duplicate") {
      const status = await getFreshaEventStatus(eventKey);
      if (status === "processed") {
        logEvent("duplicate_ignored", { eventKey });
        return Response.json({ ok: true, duplicate: true });
      }
      logEvent("event_already_processing", { eventKey, status });
      return Response.json({ ok: false, retryable: true, reason: "event_processing" }, { status: 503, headers: { "Retry-After": "30" } });
    }

    const target: AppointmentSnapshot = { ...parsed.appointment };
    const previousFromEmail = parsed.oldAppointment;

    try {
      const latest = parsed.bookingReference ? await getLatestFreshaBooking(parsed.bookingReference) : null;
      const latestSnapshot: AppointmentSnapshot = {
        technician: latest?.technician ?? null,
        startAt: iso(latest?.start_at),
        durationMinutes: latest?.duration_minutes ?? null,
      };
      if (parsed.eventType === "BOOKING_RESCHEDULED") {
        target.technician ??= previousFromEmail.technician ?? latestSnapshot.technician;
        target.durationMinutes ??= previousFromEmail.durationMinutes ?? latestSnapshot.durationMinutes;
      }
      const durationDefaulted = target.durationMinutes === null && Boolean(target.startAt);
      if (durationDefaulted) target.durationMinutes = DEFAULT_DURATION_MINUTES;
      if (parsed.eventType !== "BOOKING_CANCELLED" && !usable(target)) {
        await markFreshaEventProcessed(eventKey, null);
        const missingFields = targetMissingFields(target, parsed);
        const foundFields = parsed.diagnostics.foundFields;
        logEvent("event_skipped", {
          eventKey,
          eventType: parsed.eventType,
          event: parsed.diagnostics.event,
          reason: "booking_details_unrecognized",
          missingFields,
          foundFields,
          parserMissingFields: parsed.diagnostics.missingFields,
          source: parsed.diagnostics.source,
          target,
        });
        const debug = debugEnabled(request)
          ? {
            target,
            oldAppointment: parsed.oldAppointment,
            bookingReference: parsed.bookingReference,
            diagnostics: parsed.diagnostics,
            durationDefaulted,
          }
          : undefined;
        return Response.json({ ok: true, processed: false, reason: "booking_details_unrecognized", event: parsed.diagnostics.event, missingFields, foundFields, debug });
      }
      if (durationDefaulted) logEvent("duration_defaulted", { eventKey, durationMinutes: DEFAULT_DURATION_MINUTES });
      const previousSnapshot: AppointmentSnapshot = {
        technician: previousFromEmail.technician ?? latestSnapshot.technician,
        startAt: previousFromEmail.startAt ?? latestSnapshot.startAt,
        durationMinutes: previousFromEmail.durationMinutes ?? latestSnapshot.durationMinutes ?? (previousFromEmail.startAt ? DEFAULT_DURATION_MINUTES : null),
      };
      const trackedSquareId = latest?.event_type === "BOOKING_CANCELLED" ? null : latest?.square_booking_id ?? null;

      if (parsed.eventType === "BOOKING_CANCELLED" || parsed.eventType === "BOOKING_RESCHEDULED") {
        if (parsed.eventType === "BOOKING_RESCHEDULED" && latest && latest.event_type !== "BOOKING_CANCELLED" && sameAppointment(latestSnapshot, target)) {
          await markFreshaEventProcessed(eventKey, latest.square_booking_id);
          logEvent("reschedule_already_applied", { eventKey, squareBookingId: latest.square_booking_id });
          return Response.json({ ok: true, processed: true, created: false, unchanged: true });
        }

        const cancellation = await cancelFreshaSquareBooking({
          eventKey,
          bookingReference: parsed.bookingReference,
          squareBookingId: trackedSquareId,
          technician: previousSnapshot.technician,
          startAt: previousSnapshot.startAt,
          durationMinutes: previousSnapshot.durationMinutes,
        });
        const oldBlockMissing = "alreadyMissing" in cancellation && cancellation.alreadyMissing;
        const ambiguous = "ambiguous" in cancellation && cancellation.ambiguous;
        const notOwned = "notOwned" in cancellation && cancellation.notOwned;
        const outcome = cancellation.cancelled
          ? "old_square_block_cancelled"
          : oldBlockMissing
            ? "old_square_block_already_absent"
            : ambiguous
              ? "old_square_block_ambiguous"
              : notOwned
                ? "old_square_booking_not_fresha_managed"
                : "old_square_block_not_removed";
        logEvent(outcome, {
          eventKey,
          eventType: parsed.eventType,
          squareBookingId: cancellation.bookingId,
        });
        if (parsed.eventType === "BOOKING_CANCELLED") {
          await markFreshaEventProcessed(eventKey, null);
          return Response.json({ ok: true, processed: true, cancelled: cancellation.cancelled, oldBlockMissing });
        }
      }

      const squareResult = await createFreshaSquareBooking({
        eventKey,
        eventType: parsed.eventType === "BOOKING_RESCHEDULED" ? parsed.eventType : "BOOKING_CREATED",
        technician: target.technician!,
        startAt: target.startAt!,
        durationMinutes: target.durationMinutes!,
        bookingReference: parsed.bookingReference,
      });
      await markFreshaEventProcessed(eventKey, squareResult.bookingId);
      logEvent(squareResult.created ? "new_square_block_created" : squareResult.occupied ? "new_square_slot_already_occupied" : "new_square_block_already_present", {
        eventKey,
        eventType: parsed.eventType,
        squareBookingId: squareResult.bookingId,
        technician: target.technician,
        startAt: target.startAt,
        durationMinutes: target.durationMinutes,
      });
      return Response.json({ ok: true, processed: true, created: squareResult.created, occupied: squareResult.occupied });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown Square booking error.";
      await markFreshaEventFailed(eventKey, message).catch((storeError) => {
        logEvent("failure_recording_failed", { eventKey, message: storeError instanceof Error ? storeError.message : "Database update failed." });
      });
      logEvent("square_processing_failed", { eventKey, eventType: parsed.eventType, message });
      return Response.json({ ok: false, processed: false, retryable: true, reason: "square_processing_failed" }, { status: 503, headers: { "Retry-After": "30" } });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown webhook processing error.";
    const invalidPayload = error instanceof WebhookPayloadError;
    logEvent("processing_failed", { eventKey, message, retryable: !invalidPayload });
    return Response.json(
      { ok: false, processed: false, retryable: !invalidPayload, reason: invalidPayload ? "invalid_payload" : "processing_failed" },
      { status: invalidPayload ? 400 : 503, headers: invalidPayload ? undefined : { "Retry-After": "30" } },
    );
  }
}
