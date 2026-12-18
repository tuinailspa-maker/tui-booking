import { sendBookingConfirmationSms as __send3BtnSms } from "@/lib/booking-sms";
import { createHash } from "node:crypto";
import { findVerifiedRetellCallContact } from "@/data/retellCallContacts";
import { torontoDateTimeToIso, parsePreferredTime, isValidDate, errorResponse, retellAuthError, findOrCreateSquareCustomer, findSquareCustomerByPhone, findService, getEligibleTeamMembers, getLiveService, getLiveServiceAddOn, isRepairTimeAllowed, matchTeamById, normalizeNorthAmericanPhone, parseRetellJson, parseServiceAddOn, parseStartAt, readCallId, readCategory, readCustomerName, readLanguage, readText, requireSquareLocation, RetellApiError, squareRequest } from "@/lib/retell-nail";

type SquareAvailability = { start_at?: string; appointment_segments?: { service_variation_id?: string; team_member_id?: string; duration_minutes?: number }[] };
type SquareBooking = { id: string; version?: number; start_at?: string; status?: string; appointment_segments?: { duration_minutes?: number; team_member_id?: string; service_variation_id?: string }[] };


function resolveStartAtFromDateAndTime(body: Record<string, unknown>): unknown {
  if (typeof body.start_at === "string" && body.start_at.trim().length > 0) {
    return body.start_at.trim();
  }
  const rawDate = typeof body.date === "string" ? body.date.trim() : "";
  const rawTime = typeof body.time === "string" ? body.time.trim() : "";
  if (isValidDate(rawDate) && rawTime) {
    const minutes = parsePreferredTime(rawTime);
    if (typeof minutes === "number") {
      return torontoDateTimeToIso(rawDate, minutes);
    }
  }
  return body.start_at;
}

async function __rawBookPOST(request: Request) {
  const authError = await retellAuthError(request);
  if (authError) return authError;
  try {
    const body = await parseRetellJson(request);
    const testMode = body.test_mode === "create_and_cancel";
    if (body.test_mode !== undefined && !testMode) {
      throw new RetellApiError('test_mode must be "create_and_cancel" when provided.', 400);
    }
    const callId = readCallId(body.call_id, testMode);
    if (testMode && !callId?.startsWith("qa-prod-")) {
      throw new RetellApiError('create_and_cancel requires a unique call_id beginning with "qa-prod-".', 400);
    }
    const verifiedContact = callId ? await findVerifiedRetellCallContact(callId) : null;
    const customerNameInput = verifiedContact?.customerName ?? readCustomerName(body.customer_name, false) ?? "Client"!;
    const rawCustomerPhone = verifiedContact?.customerPhone ?? readText(body.customer_phone, "customer_phone", 50, testMode);
    if (!rawCustomerPhone) throw new RetellApiError("customer_phone is required.", 400);
    const customerPhone = normalizeNorthAmericanPhone(rawCustomerPhone);
    const language = readLanguage(body.language);
    const category = readCategory(body.service_category);
    const rawServiceName = body.service_name ?? body.service;
    const serviceName = readText(typeof rawServiceName === "string" ? rawServiceName.replace(/^[\\"']+|[\\"']+$/g, "").trim() : rawServiceName, "service_name", 160)!;
    const startAt = parseStartAt(resolveStartAtFromDateAndTime(body));
    const notes = readText(body.notes, "notes", 500, false) ?? undefined;
    const service = findService(category, serviceName);
    const liveService = await getLiveService(service);
    const addOn = parseServiceAddOn(service, body.add_on_key);
    const liveAddOn = addOn ? await getLiveServiceAddOn(service, addOn) : null;
    if (category === "repair" && !isRepairTimeAllowed(startAt, liveService.durationMinutes)) {
      throw new RetellApiError("Nail repair appointments must start at or after 12:00 PM and finish by 6:00 PM America/Toronto time.", 400);
    }

    const eligible = getEligibleTeamMembers(category, service);
    const requestedTechnicianId = readText(body.technician_id, "technician_id", 100, false);
    const candidates = requestedTechnicianId
      ? eligible.filter((member) => member.id === requestedTechnicianId)
      : eligible;
    if (requestedTechnicianId && !candidates.length) {
      const name = matchTeamById(requestedTechnicianId);
      throw new RetellApiError(name ? `${name} is not eligible for this service.` : "technician_id is not a recognized eligible Square team member.", 400);
    }

    const locationId = requireSquareLocation();
    const windowEnd = new Date(startAt.getTime() + 60_000).toISOString();
    const availability = await squareRequest<{ availabilities?: SquareAvailability[] }>("/bookings/availability/search", {
      method: "POST",
      body: JSON.stringify({ query: { filter: {
        start_at_range: { start_at: startAt.toISOString(), end_at: new Date(Math.max(Date.parse(windowEnd), startAt.getTime() + 60 * 60 * 1000)).toISOString() },
        location_id: locationId,
        segment_filters: [
          { service_variation_id: liveService.variationId, team_member_id_filter: { any: candidates.map((member) => member.id) } },
          ...(liveAddOn ? [{ service_variation_id: liveAddOn.variationId, team_member_id_filter: { any: candidates.map((member) => member.id) } }] : []),
        ],
      } } }),
    });
    const exactSlot = (availability.availabilities ?? []).find((slot) => slot.start_at && Math.abs(Date.parse(slot.start_at) - startAt.getTime()) < 60_000);
    const baseSegment = exactSlot?.appointment_segments?.find((segment) => segment.service_variation_id === liveService.variationId && segment.team_member_id && candidates.some((member) => member.id === segment.team_member_id));
    const teamMemberId = baseSegment?.team_member_id;
    const addOnSegment = liveAddOn ? exactSlot?.appointment_segments?.find((segment) => segment.service_variation_id === liveAddOn.variationId && segment.team_member_id === teamMemberId) : undefined;
    if (!teamMemberId || (liveAddOn && !addOnSegment)) throw new RetellApiError("The selected appointment time is no longer available for an eligible technician. Please check availability again.", 409);
    const assignedTechnician = candidates.find((member) => member.id === teamMemberId)!;
    if (category === "repair" && assignedTechnician.name === "Jenny") throw new RetellApiError("Jenny cannot be assigned to nail repair appointments.", 400);
    if (category === "wax" && !getEligibleTeamMembers(category, service).some((member) => member.id === teamMemberId)) {
      throw new RetellApiError("The selected technician is not allowed for this waxing service.", 400);
    }

    const existingCustomer = testMode ? await findSquareCustomerByPhone(customerPhone) : null;
    if (testMode && !existingCustomer) {
      throw new RetellApiError("No existing Square customer was found; test mode will not create a customer profile.", 409);
    }
    const customerName = customerNameInput;
    const customer = existingCustomer ?? await findOrCreateSquareCustomer(customerName, customerPhone, notes);
    const bookingIdempotencyKey = testMode
      ? createHash("sha256").update(`retell-booking-test:${callId}:${addOn?.key ?? "none"}`).digest("hex")
      : createHash("sha256").update(["retell-booking", customerPhone, startAt.toISOString(), liveService.variationId, teamMemberId, addOn?.key ?? "none"].join(":")).digest("hex");
    const booking = await squareRequest<{ booking: SquareBooking }>("/bookings", {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: bookingIdempotencyKey,
        booking: {
          location_id: locationId,
          start_at: startAt.toISOString(),
          customer_id: customer.id,
          customer_note: notes ? `${notes} [language:${language}]`.slice(0, 500) : `language:${language}`,
          appointment_segments: [
            {
              duration_minutes: liveService.durationMinutes,
              service_variation_id: liveService.variationId,
              service_variation_version: liveService.version,
              team_member_id: teamMemberId,
            },
            ...(liveAddOn ? [{
              duration_minutes: liveAddOn.durationMinutes,
              service_variation_id: liveAddOn.variationId,
              service_variation_version: liveAddOn.version,
              team_member_id: teamMemberId,
            }] : []),
          ],
        },
      }),
    });
    const confirmed = booking.booking;
    if (!confirmed?.id) throw new RetellApiError("Square did not return a booking confirmation.", 502);

    if (testMode) {
      try {
        const bookingToCancel = typeof confirmed.version === "number"
          ? confirmed
          : (await squareRequest<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(confirmed.id)}`)).booking;
        if (!bookingToCancel || typeof bookingToCancel.version !== "number") {
          throw new RetellApiError("Square created the booking but did not return a version required for cancellation.", 502);
        }
        const cancellation = await squareRequest<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(confirmed.id)}/cancel`, {
          method: "POST",
          body: JSON.stringify({
            idempotency_key: createHash("sha256").update(`retell-booking-test-cancel:${callId}`).digest("hex"),
            booking_version: bookingToCancel.version,
          }),
        });
        return Response.json({
          ok: true,
          test_mode: "create_and_cancel",
          created: { booking_id: confirmed.id, status: confirmed.status ?? "ACCEPTED", start_at: confirmed.start_at ?? startAt.toISOString() },
          cancellation: { ok: true, booking_id: cancellation.booking?.id ?? confirmed.id, status: cancellation.booking?.status ?? "UNKNOWN" },
        }, { status: 200 });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Square cancellation failed.";
        return Response.json({
          ok: false,
          test_mode: "create_and_cancel",
          created: { booking_id: confirmed.id, status: confirmed.status ?? "ACCEPTED", start_at: confirmed.start_at ?? startAt.toISOString() },
          cancellation: { ok: false, error: message },
        }, { status: 502 });
      }
    }

    return Response.json({ ok: true, booking_id: confirmed.id, summary: {
      customer_name: customerName,
      service: addOn ? `${service.nameEn} + ${addOn.nameEn}` : service.nameEn,
      start_at: confirmed.start_at ?? startAt.toISOString(),
      technician: assignedTechnician.name,
      status: confirmed.status ?? "ACCEPTED",
      language,
    } }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

/* __SMS_3BTN_HOOK__ */
export async function POST(request: Request) {
  const cloned = request.clone();
  const response = await __rawBookPOST(request);
  if (response.ok) {
    try {
      const reqBody = (await cloned.json().catch(() => ({}))) as Record<string, unknown>;
      const args = (reqBody.args && typeof reqBody.args === "object" ? reqBody.args : reqBody) as Record<string, unknown>;
      const resBody = (await response.clone().json().catch(() => ({}))) as Record<string, unknown>;
      if (resBody.ok === true) {
        const bObj = (resBody.booking && typeof resBody.booking === "object" ? resBody.booking : {}) as Record<string, unknown>;
        const phone = String(args.customer_phone ?? args.caller_phone ?? reqBody.customer_phone ?? "").trim();
        const bookingId = typeof resBody.booking_id === "string" ? resBody.booking_id : typeof bObj.id === "string" ? bObj.id : null;
        const startAtIso = typeof resBody.start_at === "string" ? resBody.start_at : typeof bObj.start_at === "string" ? bObj.start_at : null;
        if (phone) {
          await __send3BtnSms({
            phone,
            customerName: typeof args.customer_name === "string" ? args.customer_name : null,
            service: typeof args.service === "string" ? args.service : typeof args.service_name === "string" ? args.service_name : null,
            date: typeof args.date === "string" ? args.date : null,
            time: typeof args.time === "string" ? args.time : null,
            startAtIso,
            bookingId,
            language: typeof args.language === "string" ? args.language : typeof args.lang === "string" ? args.lang : null,
          });
        }
      }
    } catch (e) {
      console.error("[book] 3-button SMS send error:", e);
    }
  }
  return response;
}
