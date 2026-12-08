import { createHash } from "node:crypto";
import { findVerifiedRetellCallContact } from "@/data/retellCallContacts";
import { errorResponse, authorizeRetell, findService, getEligibleTeamMembers, getLiveService, isRepairTimeAllowed, matchTeamById, normalizeNorthAmericanPhone, parseJson, parseStartAt, readCallId, readCategory, readLanguage, readText, requireSquareLocation, RetellApiError, squareRequest } from "@/lib/retell-nail";

type SquareCustomer = { id: string };
type SquareAvailability = { start_at?: string; appointment_segments?: { team_member_id?: string; duration_minutes?: number }[] };
type SquareBooking = { id: string; start_at?: string; status?: string; appointment_segments?: { duration_minutes?: number; team_member_id?: string; service_variation_id?: string }[] };

async function findOrCreateCustomer(name: string, phone: string, note?: string) {
  const search = await squareRequest<{ customers?: { id: string; phone_number?: string }[] }>("/customers/search", {
    method: "POST",
    body: JSON.stringify({ query: { filter: { phone_number: { exact: phone } } }, limit: 10 }),
  });
  const existing = search.customers?.find((customer) => customer.phone_number === phone) ?? search.customers?.[0];
  if (existing) return existing;
  const [givenName, ...familyParts] = name.split(/\s+/);
  const created = await squareRequest<{ customer: SquareCustomer }>("/customers", {
    method: "POST",
    body: JSON.stringify({ idempotency_key: createHash("sha256").update(`customer:${phone}`).digest("hex"), given_name: givenName, family_name: familyParts.join(" ") || undefined, phone_number: phone, note }),
  });
  return created.customer;
}

export async function POST(request: Request) {
  if (!authorizeRetell(request)) return Response.json({ ok: false, error: "Unauthorized webhook request." }, { status: 401 });
  try {
    const body = await parseJson(request);
    const callId = readCallId(body.call_id, false);
    const verifiedContact = callId ? await findVerifiedRetellCallContact(callId) : null;
    const customerName = verifiedContact?.customerName ?? readText(body.customer_name, "customer_name", 120)!;
    const customerPhone = verifiedContact?.customerPhone ?? normalizeNorthAmericanPhone(readText(body.customer_phone, "customer_phone", 50)!);
    const language = readLanguage(body.language);
    const category = readCategory(body.service_category);
    const serviceName = readText(body.service_name, "service_name", 160)!;
    const startAt = parseStartAt(body.start_at);
    const notes = readText(body.notes, "notes", 500, false) ?? undefined;
    const service = findService(category, serviceName);
    const liveService = await getLiveService(service);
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
        start_at_range: { start_at: startAt.toISOString(), end_at: windowEnd },
        location_id: locationId,
        segment_filters: [{ service_variation_id: liveService.variationId, team_member_id_filter: { any: candidates.map((member) => member.id) } }],
      } } }),
    });
    const exactSlot = (availability.availabilities ?? []).find((slot) => slot.start_at && Math.abs(Date.parse(slot.start_at) - startAt.getTime()) < 60_000);
    const teamMemberId = exactSlot?.appointment_segments?.find((segment) => segment.team_member_id && candidates.some((member) => member.id === segment.team_member_id))?.team_member_id;
    if (!teamMemberId) throw new RetellApiError("The selected appointment time is no longer available for an eligible technician. Please check availability again.", 409);
    const assignedTechnician = candidates.find((member) => member.id === teamMemberId)!;
    if (category === "repair" && assignedTechnician.name === "Jenny") throw new RetellApiError("Jenny cannot be assigned to nail repair appointments.", 400);
    if (category === "wax" && !getEligibleTeamMembers(category, service).some((member) => member.id === teamMemberId)) {
      throw new RetellApiError("The selected technician is not allowed for this waxing service.", 400);
    }

    const customer = await findOrCreateCustomer(customerName, customerPhone, notes);
    const booking = await squareRequest<{ booking: SquareBooking }>("/bookings", {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: createHash("sha256").update(["retell-booking", customerPhone, startAt.toISOString(), liveService.variationId, teamMemberId].join(":")).digest("hex"),
        booking: {
          location_id: locationId,
          start_at: startAt.toISOString(),
          customer_id: customer.id,
          customer_note: notes ? `${notes} [language:${language}]`.slice(0, 500) : `language:${language}`,
          appointment_segments: [{
            duration_minutes: liveService.durationMinutes,
            service_variation_id: liveService.variationId,
            service_variation_version: liveService.version,
            team_member_id: teamMemberId,
          }],
        },
      }),
    });
    const confirmed = booking.booking;
    if (!confirmed?.id) throw new RetellApiError("Square did not return a booking confirmation.", 502);

    return Response.json({ ok: true, booking_id: confirmed.id, summary: {
      customer_name: customerName,
      service: service.nameEn,
      start_at: confirmed.start_at ?? startAt.toISOString(),
      technician: assignedTechnician.name,
      status: confirmed.status ?? "ACCEPTED",
      language,
    } }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
