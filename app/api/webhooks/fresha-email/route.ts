import { createHash, timingSafeEqual } from "node:crypto";
import { freshaGuestNumber, freshaGuestReference, isFreshaReportEmail, knownTechnician, parseFreshaEmail, resolveSpaTimeZone } from "@/data/freshaEmailParser";
import { maskContact, maskName } from "@/data/freshaBookingDetails";
import { squareShiftTechnician } from "@/data/freshaShift";
import { decodeEncodedWords, decodeMimeEmail, looksLikeMime } from "@/data/freshaMime";
import { containsFreshaSyncMarker, freshaNoteFromSellerNote } from "@/data/freshaLoopGuard";
import { cancelFreshaSquareBooking, createFreshaSquareBooking, freshaHoldTechnician, FreshaSquareError, rescheduleFreshaSquareBooking } from "@/data/freshaSquare";
import {
  claimFreshaEvent,
  fillFreshaCancelledSlot,
  getFreshaEventStatus,
  getLatestFreshaBooking,
  getLatestFreshaGuestBookings,
  markFreshaEventFailed,
  markFreshaEventProcessed,
  updateFreshaEventCustomer,
} from "@/data/freshaWebhookStore";
import type { AppointmentSnapshot } from "@/data/freshaEmailParser";

const MAX_BODY_BYTES = 1_000_000;

type EmailPayload = {
  from: string;
  subject: string;
  text: string;
  html: string;
  raw: string;
  /** text/calendar (.ics) part decoded from the MIME email, when Fresha attached an invite. */
  calendar?: string;
  sentAt: string;
  format: "form" | "json" | "mime" | "html" | "text";
  mimeParts: string[];
};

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
    from: firstString(source.from, source.sender, headers.from, headers.From),
    subject: firstString(source.subject, headers.subject, headers.Subject, headers["x-email-subject"]),
    text: firstString(source.text, source.plain, source.body_text, source.email_text),
    html: firstString(source.html, source.body_html),
    raw: firstString(source.raw, source.email, source.body, source.content),
    sentAt: firstString(
      source.receivedAt, source.received_at, source.sentAt, source.sent_at, source.date, source.timestamp,
      headers.date, headers.Date,
    ),
  };
}

// Weekday-only dates ("Monday, 1:15 PM") are resolved relative to when the email was sent, not when it reached us.
function referenceDate(sentAt: string, received: Date) {
  const numeric = /^\d{10,13}$/.test(sentAt) ? Number(sentAt) * (sentAt.length === 10 ? 1000 : 1) : NaN;
  const parsed = Number.isFinite(numeric) ? new Date(numeric) : sentAt ? new Date(sentAt) : null;
  const usableDate = parsed && !Number.isNaN(parsed.getTime()) && Math.abs(parsed.getTime() - received.getTime()) < 30 * 24 * 60 * 60_000;
  return usableDate ? { now: parsed, source: "email_date" as const } : { now: received, source: sentAt ? "received_invalid_email_date" as const : "received" as const };
}

async function readEmailPayload(request: Request): Promise<EmailPayload> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) throw new WebhookPayloadError("Webhook payload exceeds the 1 MB limit.");
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("multipart/form-data") || contentType.includes("application/x-www-form-urlencoded")) {
    const form = await request.formData();
    const fields = Object.fromEntries([...form.entries()].map(([key, value]) => [key, typeof value === "string" ? value : ""]));
    const values = payloadFields(fields);
    return withDecodedMime({ ...values, raw: values.raw || values.text || values.html, format: "form", mimeParts: [] });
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
    fields.from ||= nestedFields.from;
    fields.subject ||= nestedFields.subject;
    fields.text ||= nestedFields.text;
    fields.html ||= nestedFields.html;
    fields.raw ||= nestedFields.raw;
    fields.sentAt ||= nestedFields.sentAt || request.headers.get("x-email-date")?.trim() || "";
    return withDecodedMime({ ...fields, raw: fields.raw || fields.text || fields.html || raw, format: "json", mimeParts: [] });
  }

  const headerSubject = request.headers.get("x-email-subject") ?? "";
  const headerFrom = request.headers.get("x-email-from") ?? "";
  const sentAt = request.headers.get("x-email-date")?.trim() ?? "";
  if (looksLikeMime(raw)) {
    return withDecodedMime({ from: headerFrom, subject: headerSubject, text: "", html: "", raw, sentAt, format: "mime", mimeParts: [] });
  }
  if (contentType.includes("text/html") || /^\s*<(?:!doctype|html|body|div|table|p)\b/i.test(raw)) {
    return { from: headerFrom, subject: headerSubject, text: "", html: raw, raw, sentAt, format: "html", mimeParts: [] };
  }
  return { from: headerFrom, subject: headerSubject, text: raw.trim(), html: "", raw, sentAt, format: "text", mimeParts: [] };
}

function withDecodedMime(payload: EmailPayload): EmailPayload {
  const subject = decodeEncodedWords(payload.subject);
  if (!payload.raw || !looksLikeMime(payload.raw)) return { ...payload, subject };
  const decoded = decodeMimeEmail(payload.raw);
  const rawIsBody = payload.text === payload.raw || payload.html === payload.raw;
  return {
    ...payload,
    format: payload.format === "mime" ? "mime" : payload.format,
    from: payload.from || decoded.from,
    sentAt: payload.sentAt || decoded.date,
    subject: subject || decoded.subject,
    text: rawIsBody || !payload.text ? decoded.text : payload.text,
    html: rawIsBody || !payload.html ? decoded.html : payload.html,
    calendar: payload.calendar || decoded.calendar,
    mimeParts: decoded.parts,
  };
}

function senderDomain(from: string) {
  return from.match(/@([A-Za-z0-9.-]+)/)?.[1]?.toLowerCase() ?? null;
}

function usable(snapshot: AppointmentSnapshot): snapshot is AppointmentSnapshot & { technician: string; startAt: string; durationMinutes: number } {
  return Boolean(snapshot.technician && snapshot.startAt && Number.isInteger(snapshot.durationMinutes) && snapshot.durationMinutes! > 0);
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
    logEvent("email_received", {
      contentType: request.headers.get("content-type")?.split(";")[0] ?? null,
      format: email.format,
      mimeParts: email.mimeParts,
      senderDomain: senderDomain(email.from),
      subjectLength: email.subject.length,
      textLength: email.text.length,
      htmlLength: email.html.length,
      rawLength: email.raw.length,
    });
    if (!email.text && !email.html && email.format === "mime") {
      logEvent("mime_body_missing", { mimeParts: email.mimeParts, hint: "The raw MIME message had no decodable text/plain or text/html part." });
    }

    const markerFields = (["subject", "text", "html"] as const).filter((field) => containsFreshaSyncMarker(email[field]));
    if (markerFields.length) {
      logEvent("loop_guard_ignored", { source: "square_sync_marker", fields: markerFields });
      return Response.json({ ok: true, processed: false, reason: "fresha_sync_loop_guard" });
    }

    if (isFreshaReportEmail(email)) {
      logEvent("report_email_ignored", { subject: email.subject?.slice(0, 120) });
      return Response.json({ ok: true, processed: false, reason: "fresha_report_email" });
    }

    // process.env.TZ is ":UTC" on Vercel/Lambda and is the server zone, not the spa's, so it is deliberately ignored.
    const zone = resolveSpaTimeZone(process.env.SPA_TIMEZONE);
    if (zone.rejected.length) logEvent("time_zone_invalid", { rejected: zone.rejected, using: zone.timeZone });
    const timeZone = zone.timeZone;
    // The salon's own numbers appear in Fresha footers and must never be mistaken for the client's.
    const salonPhones = [process.env.OWNER_PHONE_NUMBER, process.env.TWILIO_PHONE_NUMBER, process.env.TWILIO_FROM_NUMBER]
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value));
    const reference = referenceDate(email.sentAt, new Date());
    const parsed = parseFreshaEmail(email, timeZone, reference.now, { excludedPhones: salonPhones });
    // One Fresha account booking for two people sends one email per guest under the same reference;
    // each guest gets its own "<ref>-G<n>" so dedupe, reschedule and cancel never touch the other guest.
    const freshaReference = parsed.bookingReference;
    const guestNumber = freshaGuestNumber(email.subject, email.text || email.html);
    const guestLabel = guestNumber && freshaReference ? `Guest ${guestNumber}` : null;
    parsed.bookingReference = freshaGuestReference(freshaReference, guestLabel ? guestNumber : null);
    // A technician the email names exactly is kept; anything else lands on the shared waiting column for the manager to assign.
    const holdTechnician = freshaHoldTechnician();
    const emailTechnician = parsed.appointment.technician;
    const matchedTechnician = knownTechnician(emailTechnician);
    const assignedTechnician = matchedTechnician ?? holdTechnician;
    const technicianAssignment = matchedTechnician ? "email" : "hold";
    // Each slot is mapped by its own start time so a Jenny reschedule can move between the morning and afternoon columns.
    parsed.appointment.technician = squareShiftTechnician(assignedTechnician, parsed.appointment.startAt) ?? assignedTechnician;
    const oldFreshaTechnician = knownTechnician(parsed.oldAppointment.technician) ?? assignedTechnician;
    parsed.oldAppointment.technician = squareShiftTechnician(oldFreshaTechnician, parsed.oldAppointment.startAt) ?? oldFreshaTechnician;
    const shiftMapped = parsed.appointment.technician !== assignedTechnician;
    const normalizedEmail = `${email.subject}\n${email.text || email.html || email.raw}`.replace(/\s+/g, " ").trim().toLowerCase();
    const contentHash = createHash("sha256").update(normalizedEmail).digest("hex");
    // "v2" lets emails that the previous parser silently skipped (and marked processed) be resent; Square-side checks prevent duplicate blocks.
    eventKey = `v2:${parsed.bookingReference ? `booking:${parsed.bookingReference.toLowerCase()}` : "email"}:${parsed.eventType}:${contentHash}`;

    logEvent("email_parsed", {
      eventKey,
      eventType: parsed.eventType,
      bookingReference: parsed.bookingReference,
      freshaReference,
      guestLabel,
      appointment: parsed.appointment,
      oldAppointment: parsed.oldAppointment,
      holdTechnician,
      emailTechnician,
      technicianAssignment,
      shiftMapped,
      timeZone,
      referenceDate: { source: reference.source, at: reference.now.toISOString() },
      diagnostics: parsed.diagnostics,
    });
    logEvent("booking_details_parsed", {
      eventKey,
      customer: {
        name: maskName(parsed.customer.name),
        phone: maskContact(parsed.customer.phone),
        email: maskContact(parsed.customer.email),
        hidden: parsed.customer.hidden,
      },
      services: parsed.services.map((service) => ({
        name: service.name,
        durationMinutes: service.durationMinutes,
        priceCents: service.priceCents,
        currency: service.currency,
      })),
      diagnostics: parsed.detailsDiagnostics,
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
      customerName: parsed.customer.name,
      customerPhone: parsed.customer.phone,
      customerEmail: parsed.customer.email,
      services: parsed.services,
    };
    const claim = await claimFreshaEvent(details);
    logEvent("event_claim", { eventKey, claim });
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
      if (parsed.eventType === "BOOKING_CANCELLED" && !guestLabel && !latest && parsed.bookingReference) {
        // A cancellation that names no guest releases every guest block of that Fresha booking.
        const guests = (await getLatestFreshaGuestBookings(parsed.bookingReference)).filter((guest) => guest.event_type !== "BOOKING_CANCELLED");
        if (guests.length) {
          let cancelledCount = 0;
          let releasedId: string | null = null;
          for (const guest of guests) {
            const slot: AppointmentSnapshot = { technician: guest.technician, startAt: iso(guest.start_at), durationMinutes: guest.duration_minutes };
            const cancellation = await cancelFreshaSquareBooking({
              eventKey,
              bookingReference: guest.booking_reference,
              squareBookingId: guest.square_booking_id,
              technician: slot.technician,
              startAt: slot.startAt,
              durationMinutes: slot.durationMinutes,
            });
            cancelledCount += cancellation.cancelledCount ?? 0;
            releasedId ??= cancellation.bookingId ?? guest.square_booking_id;
            await fillFreshaCancelledSlot(eventKey, slot);
          }
          await markFreshaEventProcessed(eventKey, releasedId);
          logEvent("fresha_group_cancellation_applied", { eventKey, bookingReference: parsed.bookingReference, guests: guests.map((guest) => guest.booking_reference), cancelledCount });
          return Response.json({ ok: true, processed: true, cancelled: cancelledCount > 0, cancelledCount, guests: guests.length });
        }
      }
      if (latest) logEvent("previous_sync_found", { eventKey, latest: latestSnapshot, latestEventType: latest.event_type, squareBookingId: latest.square_booking_id });
      if (parsed.eventType !== "BOOKING_CANCELLED" && !usable(target)) {
        const missing = [
          !target.technician && "technician",
          !target.startAt && "startAt",
          !(Number.isInteger(target.durationMinutes) && target.durationMinutes! > 0) && "durationMinutes",
        ].filter(Boolean) as string[];
        // Recorded as failed (not processed) so the same email can be resent after a parser or config fix.
        await markFreshaEventFailed(eventKey, `Incomplete appointment details: missing ${missing.join(", ")}. ${parsed.diagnostics.missing.join("; ")}`);
        logEvent("event_rejected_incomplete", {
          eventKey,
          eventType: parsed.eventType,
          missing,
          target,
          diagnostics: parsed.diagnostics,
        });
        return Response.json(
          { ok: false, processed: false, retryable: false, reason: "booking_details_unrecognized", missing, diagnostics: parsed.diagnostics.missing },
          { status: 422 },
        );
      }
      const previousSnapshot: AppointmentSnapshot = {
        technician: previousFromEmail.technician ?? latestSnapshot.technician,
        startAt: previousFromEmail.startAt ?? latestSnapshot.startAt,
        durationMinutes: previousFromEmail.durationMinutes ?? latestSnapshot.durationMinutes,
      };
      const trackedSquareId = latest?.event_type === "BOOKING_CANCELLED" ? null : latest?.square_booking_id ?? null;

      // Reschedule emails often omit the client, services and notes; reuse what the original booking email gave us.
      const inherited = parsed.eventType === "BOOKING_RESCHEDULED" && latest;
      const customer = {
        name: parsed.customer.name ?? (inherited ? latest.customer_name : null),
        phone: parsed.customer.phone ?? (inherited ? latest.customer_phone : null),
        email: parsed.customer.email ?? (inherited ? latest.customer_email : null),
        hidden: parsed.customer.hidden,
      };
      const services = parsed.services.length ? parsed.services : inherited ? latest.services ?? [] : [];
      const notes = parsed.notes ?? (inherited ? freshaNoteFromSellerNote(latest.seller_note) : null);
      if (inherited && (customer.name !== parsed.customer.name || services !== parsed.services)) {
        await updateFreshaEventCustomer(eventKey, { customer, services });
        logEvent("booking_details_inherited", { eventKey, customer: maskName(customer.name), services: services.map((service) => service.name) });
      }

      if (parsed.eventType === "BOOKING_CANCELLED" || parsed.eventType === "BOOKING_RESCHEDULED") {
        if (parsed.eventType === "BOOKING_RESCHEDULED" && latest && latest.event_type !== "BOOKING_CANCELLED" && sameAppointment(latestSnapshot, target)) {
          await markFreshaEventProcessed(eventKey, latest.square_booking_id);
          logEvent("reschedule_already_applied", { eventKey, squareBookingId: latest.square_booking_id });
          return Response.json({ ok: true, processed: true, created: false, unchanged: true });
        }

        if (parsed.eventType === "BOOKING_RESCHEDULED") {
          // Move the existing Blocked Time in place so its "[FRESHA] client | Tel | Services | Note" stays intact.
          const moved = await rescheduleFreshaSquareBooking({
            eventKey,
            squareBookingId: trackedSquareId,
            bookingReference: parsed.bookingReference,
            technician: target.technician!,
            startAt: target.startAt!,
            durationMinutes: target.durationMinutes!,
          });
          if (moved.updated) {
            await markFreshaEventProcessed(eventKey, moved.bookingId, { sellerNote: moved.sellerNote });
            logEvent("square_block_rescheduled_in_place", { eventKey, squareBookingId: moved.bookingId, target });
            return Response.json({ ok: true, processed: true, created: false, updated: true, action: "rescheduled_in_place", squareBookingId: moved.bookingId });
          }
          logEvent("reschedule_in_place_skipped", { eventKey, reason: moved.reason, squareBookingId: moved.bookingId });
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
          squareBookingIds: cancellation.bookingIds,
          cancelledCount: cancellation.cancelledCount,
        });
        if (parsed.eventType === "BOOKING_CANCELLED") {
          await fillFreshaCancelledSlot(eventKey, previousSnapshot);
          // Storing the released Square ID lets /admin mark the original Fresha booking row as cancelled.
          await markFreshaEventProcessed(eventKey, cancellation.bookingId ?? trackedSquareId);
          logEvent("fresha_cancellation_applied", {
            eventKey,
            bookingReference: parsed.bookingReference,
            matchedBy: [trackedSquareId && "tracked_square_booking", parsed.bookingReference && "booking_reference", previousSnapshot.technician && previousSnapshot.startAt && "old_time_window"].filter(Boolean),
            slot: previousSnapshot,
            cancelledCount: cancellation.cancelledCount,
            outcome,
          });
          return Response.json({ ok: true, processed: true, cancelled: cancellation.cancelled, cancelledCount: cancellation.cancelledCount, oldBlockMissing, outcome });
        }
      }

      const squareResult = await createFreshaSquareBooking({
        eventKey,
        eventType: parsed.eventType === "BOOKING_RESCHEDULED" ? parsed.eventType : "BOOKING_CREATED",
        technician: target.technician!,
        startAt: target.startAt!,
        durationMinutes: target.durationMinutes!,
        bookingReference: parsed.bookingReference,
        customer,
        services,
        notes,
        guestLabel,
      });
      await markFreshaEventProcessed(eventKey, squareResult.bookingId, squareResult.created
        ? { squareCustomerId: squareResult.squareCustomerId, squareCustomerSource: squareResult.squareCustomerSource, sellerNote: squareResult.sellerNote }
        : {});
      logEvent(squareResult.created ? "new_square_block_created" : squareResult.occupied ? "new_square_slot_already_occupied" : "new_square_block_already_present", {
        eventKey,
        eventType: parsed.eventType,
        squareBookingId: squareResult.bookingId,
        technician: target.technician,
        startAt: target.startAt,
        durationMinutes: target.durationMinutes,
      });
      return Response.json({
        ok: true,
        processed: true,
        created: squareResult.created,
        occupied: squareResult.occupied,
        squareBookingId: squareResult.bookingId,
        reason: squareResult.occupied ? "square_slot_already_occupied_by_another_booking" : undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown Square booking error.";
      await markFreshaEventFailed(eventKey, message).catch((storeError) => {
        logEvent("failure_recording_failed", { eventKey, message: storeError instanceof Error ? storeError.message : "Database update failed." });
      });
      logEvent("square_processing_failed", {
        eventKey,
        eventType: parsed.eventType,
        message,
        squareStatus: error instanceof FreshaSquareError ? error.status ?? null : null,
        squareCode: error instanceof FreshaSquareError ? error.code ?? null : null,
        technician: target.technician,
        startAt: target.startAt,
        durationMinutes: target.durationMinutes,
      });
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
