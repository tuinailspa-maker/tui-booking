const MIN_SQUARE_AVAILABILITY_MS = 60 * 60 * 1000;
function clampMinOneHourEndMs(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs)) return endMs;
  if (!Number.isFinite(endMs) || endMs - startMs < MIN_SQUARE_AVAILABILITY_MS) {
    return startMs + MIN_SQUARE_AVAILABILITY_MS;
  }
  return endMs;
}
import { errorResponse, retellAuthError, findService, getEligibleTeamMembers, getLiveService, getLiveServiceAddOn, isValidDate, parseRetellJson, parsePreferredTime, parseServiceAddOn, readCategory, readText, requireSquareLocation, RetellApiError, squareRequest, torontoDateTimeToIso } from "@/lib/retell-nail";
import { SQUARE_NAIL_TIME_ZONE } from "@/lib/square-nail-map";

type SquareAvailability = {
  start_at?: string;
  appointment_segments?: { service_variation_id?: string; team_member_id?: string; duration_minutes?: number }[];
};

export async function POST(request: Request) {
  const authError = await retellAuthError(request);
  if (authError) return authError;
  try {
    const body = await parseRetellJson(request);
    const category = readCategory(body.service_category);
    const serviceName = readText(body.service_name, "service_name", 160)!;
    const preferredDate = body.preferred_date;
    if (!isValidDate(preferredDate)) throw new RetellApiError("preferred_date must be a valid YYYY-MM-DD date.", 400);
    const preferredTimeMinutes = parsePreferredTime(body.preferred_time);
    const preferredTechnician = readText(body.preferred_technician, "preferred_technician", 100, false);
    const service = findService(category, serviceName);
    const liveService = await getLiveService(service);
    const addOn = parseServiceAddOn(service, body.add_on_key);
    const liveAddOn = addOn ? await getLiveServiceAddOn(service, addOn) : null;
    const eligible = getEligibleTeamMembers(category, service);
    const filtered = preferredTechnician
      ? eligible.filter((member) => member.name.toLowerCase() === preferredTechnician.toLowerCase() || member.id === preferredTechnician)
      : eligible;
    if (preferredTechnician && !filtered.length) throw new RetellApiError("That technician is not eligible for this service.", 400);

    const startMinute = category === "repair" ? 12 * 60 : 0;
    const endMinute = category === "repair" ? 18 * 60 : 24 * 60;
    const locationId = requireSquareLocation();
    const result = await squareRequest<{ availabilities?: SquareAvailability[] }>("/bookings/availability/search", {
      method: "POST",
      body: JSON.stringify({ query: { filter: {
        start_at_range: { start_at: torontoDateTimeToIso(preferredDate, startMinute), end_at: torontoDateTimeToIso(preferredDate, endMinute) },
        location_id: locationId,
        segment_filters: [
          { service_variation_id: liveService.variationId, team_member_id_filter: { any: filtered.map((member) => member.id) } },
          ...(liveAddOn ? [{ service_variation_id: liveAddOn.variationId, team_member_id_filter: { any: filtered.map((member) => member.id) } }] : []),
        ],
      } } }),
    });
    const allowedById = new Map(filtered.map((member) => [member.id, member]));
    const slots = (result.availabilities ?? []).flatMap((availability) => {
      if (!availability.start_at) return [];
      const date = new Date(availability.start_at);
      if (!Number.isFinite(date.getTime())) return [];
      const segments = availability.appointment_segments ?? [];
      const baseSegment = segments.find((item) => item.service_variation_id === liveService.variationId && item.team_member_id && allowedById.has(item.team_member_id));
      if (!baseSegment?.team_member_id) return [];
      const addOnSegment = liveAddOn ? segments.find((item) => item.service_variation_id === liveAddOn.variationId && item.team_member_id === baseSegment.team_member_id) : undefined;
      if (liveAddOn && !addOnSegment) return [];
      const localTime = new Intl.DateTimeFormat("en-GB", { timeZone: SQUARE_NAIL_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
      const [hour, minute] = localTime.split(":").map(Number);
      const start = hour * 60 + minute;
      const duration = (baseSegment.duration_minutes ?? liveService.durationMinutes) + (liveAddOn ? addOnSegment?.duration_minutes ?? liveAddOn.durationMinutes : 0);
      if (category === "repair" && (start < 720 || start + duration > 1080)) return [];
      return [{ start_at: date.toISOString(), duration_minutes: duration, technician: allowedById.get(baseSegment.team_member_id)! }];
    }).sort((a, b) => {
      if (preferredTimeMinutes === null) return a.start_at.localeCompare(b.start_at);
      const toMinutes = (slot: typeof a) => {
        const formatted = new Intl.DateTimeFormat("en-GB", { timeZone: SQUARE_NAIL_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(slot.start_at));
        const [hour, minute] = formatted.split(":").map(Number);
        return hour * 60 + minute;
      };
      return Math.abs(toMinutes(a) - preferredTimeMinutes) - Math.abs(toMinutes(b) - preferredTimeMinutes);
    }).slice(0, 80);

    return Response.json({ ok: true, service: { category, name: service.nameEn, variation_id: liveService.variationId }, add_on: addOn ? { key: addOn.key, name: addOn.nameEn } : null, preferred_date: preferredDate, timezone: SQUARE_NAIL_TIME_ZONE, slots });
  } catch (error) {
    return errorResponse(error);
  }
}
