import { NextResponse } from "next/server";
import { isVerifiedAdmin, verifyAdminSession } from "@/data/teamAccess";
import { checkedInAtByBookingId, executeOwnerCheckIn } from "@/data/ownerCheckin";
import { SQUARE_API_VERSION } from "@/data/squareConfig";
import { bumpSquareSyncVersion } from "@/data/squareSync";
import { getStaffRoster, isStaffFree } from "@/data/squareStaff";
import { allServices, selectedServiceDuration, selectedServicePrice, serviceById, serviceDisplayNameWithAddOn, type ServiceAddOnKey } from "@/data/serviceTree";
import { BUSINESS_TIME_ZONE, isWithinBusinessHours } from "@/data/staffSchedule";
import { getSquareAvailableStarts } from "@/data/squareAvailability";
import { buildWeeklyShiftsForDate, subtractBusyFromShifts, type StaffShiftWindow, type StaffShiftsMap } from "@/data/adminShifts";
import { getServiceVariationLinks } from "@/data/squareVariations";
import { sourceFromNotes } from "@/data/bookingSource";
import { freshaClientFromSellerNote } from "@/data/freshaLoopGuard";
import { buildGuestSegments, SegmentMappingError, type AppointmentSegment } from "@/data/squareSegments";
import { extendVariationIndex, groupSquareBookings, loadVariationIndex, segmentVariationIds, reconcileSquareCheckouts, resolveBookingSelection, type ReconciledCheckout } from "@/data/squareCheckoutSync";

const SQUARE_PRODUCTION_URL = "https://connect.squareup.com/v2";
const SQUARE_SANDBOX_URL = "https://connect.squareupsandbox.com/v2";
const ADMIN_LOCATION_ID = process.env.SQUARE_LOCATION_ID || "R73A64VPAR34X";
const SHIFT_STAFF = [
  { name: "Jenny", teamMemberId: "TMeOgAbe7NNuvMjT" },
  { name: "Melika", teamMemberId: "TM1-LEgXD0We2PeB" },
  { name: "Nana", teamMemberId: "TMepcy8rc3Xdpaer" },
  { name: "Option 1", teamMemberId: "TMDUlMsVM52uJQkZ" },
  { name: "Option 2", teamMemberId: "TM2Kn6S4wougfdpF" },
] as const;
const INACTIVE_STATUSES = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "COMPLETED", "NO_SHOW"]);
const BUSY_STATUSES = new Set(["BUSY", "BLOCKED", "BLOCKED_OFF", "UNAVAILABLE", "HOLD", "HELD"]);
const NO_SERVICE_MARKER = "[TUI_NO_SERVICE]";


type SquareBooking = {
  id: string;
  version?: number;
  status?: string;
  start_at?: string;
  location_id?: string;
  customer_id?: string;
  seller_note?: string;
  customer_note?: string;
  appointment_segments?: { duration_minutes?: number; team_member_id?: string; service_variation_id?: string }[];
};
type SquareCustomer = { given_name?: string; family_name?: string; phone_number?: string };
type SquareCatalogItem = { item_data?: { name?: string; variations?: { id: string; item_variation_data?: { name?: string; price_money?: { amount?: number } } }[] } };

type ServiceSelection = { serviceIds: string[]; addOns: Record<string, ServiceAddOnKey> };

function preserveSegmentTeamAssignments(
  nextSegments: AppointmentSegment[],
  currentSegments: NonNullable<SquareBooking["appointment_segments"]>,
  fallbackTeamMemberId: string,
): AppointmentSegment[] {
  const teamMembersByVariation = new Map<string, string[]>();
  for (const segment of currentSegments) {
    if (!segment.service_variation_id || !segment.team_member_id) continue;
    teamMembersByVariation.set(segment.service_variation_id, [...(teamMembersByVariation.get(segment.service_variation_id) ?? []), segment.team_member_id]);
  }
  return nextSegments.map((segment) => ({
    ...segment,
    team_member_id: teamMembersByVariation.get(segment.service_variation_id)?.shift() ?? fallbackTeamMemberId,
  }));
}

function squareBaseUrl() {
  return process.env.SQUARE_ENVIRONMENT === "sandbox" ? SQUARE_SANDBOX_URL : SQUARE_PRODUCTION_URL;
}

function torontoMidnightUtc(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  const localParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(targetUtc));
  const values = Object.fromEntries(localParts.map((part) => [part.type, part.value]));
  const representedUtc = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day), Number(values.hour), Number(values.minute), Number(values.second));
  return new Date(targetUtc - (representedUtc - targetUtc));
}

function nextDate(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
}

function torontoMinute(timestamp: number) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

function mergeShiftWindows(windows: StaffShiftWindow[]): StaffShiftWindow[] {
  const merged: StaffShiftWindow[] = [];
  for (const window of windows.sort((left, right) => left.startMinute - right.startMinute)) {
    const previous = merged[merged.length - 1];
    if (previous && window.startMinute <= previous.endMinute) {
      previous.endMinute = Math.max(previous.endMinute, window.endMinute);
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

function isBusyBooking(booking: SquareBooking) {
  const status = (booking.status ?? "").trim().toUpperCase();
  const hasService = booking.appointment_segments?.some((segment) => Boolean(segment.service_variation_id)) ?? false;
  return BUSY_STATUSES.has(status) || !booking.customer_id || !hasService;
}

function minuteWithinDay(timestamp: number, startAt: number, endAt: number) {
  if (timestamp <= startAt) return 0;
  if (timestamp >= endAt) return 24 * 60;
  return torontoMinute(timestamp);
}

function getBusyWindowsByTeamMember(bookings: SquareBooking[], startAt: Date, endAt: Date) {
  const windowsByTeamMember = new Map<string, StaffShiftWindow[]>();
  for (const booking of bookings) {
    const startMs = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
    if (!Number.isFinite(startMs)) continue;
    let segmentStartMs = startMs;
    for (const segment of booking.appointment_segments ?? []) {
      const durationMinutes = Math.max(0, segment.duration_minutes ?? 0);
      const segmentEndMs = segmentStartMs + durationMinutes * 60_000;
      if (segment.team_member_id && segmentEndMs > segmentStartMs && segmentStartMs < endAt.getTime() && segmentEndMs > startAt.getTime()) {
        const busyWindow = {
          startMinute: minuteWithinDay(Math.max(segmentStartMs, startAt.getTime()), startAt.getTime(), endAt.getTime()),
          endMinute: minuteWithinDay(Math.min(segmentEndMs, endAt.getTime()), startAt.getTime(), endAt.getTime()),
        };
        if (busyWindow.endMinute > busyWindow.startMinute) {
          windowsByTeamMember.set(segment.team_member_id, [...(windowsByTeamMember.get(segment.team_member_id) ?? []), busyWindow]);
        }
      }
      segmentStartMs = segmentEndMs;
    }
  }
  return windowsByTeamMember;
}

async function fetchDailyStaffShifts(
  date: string,
  startAt: Date,
  endAt: Date,
  customerBookings: SquareBooking[],
  busyWindowsByTeamMember: Map<string, StaffShiftWindow[]>,
): Promise<StaffShiftsMap> {
  const fallback = buildWeeklyShiftsForDate(date);
  const entries = await Promise.all(SHIFT_STAFF.map(async ({ name, teamMemberId }) => {
    const hasCustomerBooking = customerBookings.some((booking) =>
      Boolean(booking.customer_id) && booking.appointment_segments?.some((segment) => segment.team_member_id === teamMemberId),
    );
    const busyWindows = busyWindowsByTeamMember.get(teamMemberId) ?? [];
    try {
      const availability = await getSquareAvailableStarts(teamMemberId, startAt.getTime(), endAt.getTime(), ADMIN_LOCATION_ID);
      const availableWindows = Array.from(availability.entries()).flatMap(([startAtMs, durationMinutes]) => {
        if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) return [];
        const startMinute = torontoMinute(startAtMs);
        const endMinute = Math.min(24 * 60, startMinute + durationMinutes);
        return endMinute > startMinute ? [{ startMinute, endMinute }] : [];
      });
      const shiftWindows = availableWindows.length
        ? mergeShiftWindows(availableWindows)
        : hasCustomerBooking
          ? fallback[name] ?? []
          : [];
      return [name, subtractBusyFromShifts(shiftWindows, busyWindows)] as const;
    } catch {
      return [name, subtractBusyFromShifts(fallback[name] ?? [], busyWindows)] as const;
    }
  }));
  return Object.fromEntries(entries);
}

function parseCatalogVariation(name: string, priceCents?: number): ServiceSelection {
  const normalizedName = normalize(name);
  if (!normalizedName) return { serviceIds: [], addOns: {} };
  const exactNameMatches = allServices.filter((service) => normalize(service.nameEn) === normalizedName);
  const exactPriceMatches = exactNameMatches.filter((service) => priceCents === Math.round(service.priceCad * 100));
  if (exactPriceMatches.length === 1) return { serviceIds: [exactPriceMatches[0].id], addOns: {} };
  if (exactNameMatches.length === 1) return { serviceIds: [exactNameMatches[0].id], addOns: {} };
  const paddedName = ` ${normalizedName} `;
  const nameMatches = allServices.filter((service) => paddedName.includes(` ${normalize(service.nameEn)} `));
  const longestAliasLength = Math.max(0, ...nameMatches.map((service) => normalize(service.nameEn).length));
  const longestAliases = nameMatches.filter((service) => normalize(service.nameEn).length === longestAliasLength);
  const pricedAliases = longestAliases.filter((service) => priceCents === Math.round(service.priceCad * 100));
  const serviceMatch = pricedAliases.length === 1 ? pricedAliases[0] : longestAliases.length === 1 ? longestAliases[0] : undefined;
  if (serviceMatch) return { serviceIds: [serviceMatch.id], addOns: {} };
  const candidates = allServices.flatMap((service) => {
    const keys: (ServiceAddOnKey | undefined)[] = service.addOn ? [undefined, service.addOn.key] : [undefined];
    return keys.map((addOnKey) => ({
      service,
      addOnKey,
      priceCents: Math.round((addOnKey ? service.addOn!.priceCad : service.priceCad) * 100),
      label: normalize(serviceDisplayNameWithAddOn(service, "en", addOnKey)),
    }));
  }).filter((candidate) => candidate.label && normalizedName.includes(candidate.label));
  const longestLabel = Math.max(0, ...candidates.map((candidate) => candidate.label.length));
  const longestCandidates = candidates.filter((candidate) => candidate.label.length === longestLabel);
  const pricedCandidates = longestCandidates.filter((candidate) => candidate.priceCents === priceCents);
  const candidate = pricedCandidates.length === 1 ? pricedCandidates[0] : longestCandidates.length === 1 ? longestCandidates[0] : undefined;
  if (!candidate) return { serviceIds: [], addOns: {} };
  return { serviceIds: [candidate.service.id], addOns: candidate.addOnKey ? { [candidate.service.id]: candidate.addOnKey } : {} };
}

function normalize(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function squareAuthMessage(status: number, code: string | undefined) {
  const environment = process.env.SQUARE_ENVIRONMENT?.trim() || "production";
  if (status === 401 || code === "UNAUTHORIZED" || code === "ACCESS_TOKEN_EXPIRED" || code === "ACCESS_TOKEN_REVOKED") {
    return `Square rejected SQUARE_ACCESS_TOKEN (${code ?? "UNAUTHORIZED"}) for the ${environment} environment. The token is invalid, revoked, expired, or from the other environment — generate a new ${environment} access token in the Square Developer Dashboard and update the SQUARE_ACCESS_TOKEN variable.`;
  }
  if (status === 403 || code === "INSUFFICIENT_SCOPES" || code === "FORBIDDEN") {
    return `Square token is missing permissions (${code ?? "FORBIDDEN"}). It needs APPOINTMENTS_READ and APPOINTMENTS_WRITE (plus APPOINTMENTS_ALL_READ/WRITE for all team members).`;
  }
  return null;
}

async function squareRequest<T>(path: string, method: "GET" | "PUT" = "GET", body?: unknown): Promise<T> {
  const token = process.env.SQUARE_ACCESS_TOKEN?.trim();
  if (!token) throw new Error("SQUARE_ACCESS_TOKEN is not configured.");
  const response = await fetch(`${squareBaseUrl()}${path}`, {
    method,
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, "Square-Version": SQUARE_API_VERSION, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errors: { code?: string; detail?: string; field?: string; category?: string }[] = Array.isArray(data.errors) ? data.errors : [];
    const code = errors.find((error) => error.code)?.code;
    console.error(JSON.stringify({ service: "admin-bookings", event: "square_api_error", method, path: path.split("?")[0], status: response.status, environment: process.env.SQUARE_ENVIRONMENT?.trim() ?? null, errors: errors.map((error) => ({ category: error.category ?? null, code: error.code ?? null, field: error.field ?? null, detail: error.detail?.slice(0, 300) ?? null })) }));
    const details = errors.map((error) => error.detail).filter(Boolean).join("; ");
    throw new Error(squareAuthMessage(response.status, code) ?? (details || `Square returned HTTP ${response.status}.`));
  }
  return data as T;
}

async function fetchBookings(startAt: Date, endAt: Date) {
  const bookings: SquareBooking[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({
      location_id: ADMIN_LOCATION_ID,
      start_at_min: new Date(startAt.getTime() - 24 * 60 * 60_000).toISOString(),
      start_at_max: endAt.toISOString(),
      limit: "100",
    });
    if (cursor) query.set("cursor", cursor);
    const page = await squareRequest<{ bookings?: SquareBooking[]; cursor?: string }>(`/bookings?${query}`);
    bookings.push(...(page.bookings ?? []));
    cursor = page.cursor;
  } while (cursor);
  return bookings.filter((booking) => {
    const startTime = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
    const durationMinutes = (booking.appointment_segments ?? []).reduce((sum, segment) => sum + Math.max(0, segment.duration_minutes ?? 0), 0);
    const overlapsDay = Number.isFinite(startTime) && startTime < endAt.getTime() &&
      (startTime >= startAt.getTime() || startTime + durationMinutes * 60_000 > startAt.getTime());
    return !INACTIVE_STATUSES.has(booking.status ?? "") &&
      (!booking.location_id || booking.location_id === ADMIN_LOCATION_ID) && overlapsDay;
  });
}

async function fetchCustomer(customerId: string): Promise<SquareCustomer | null> {
  try {
    const result = await squareRequest<{ customer?: SquareCustomer }>(`/customers/${encodeURIComponent(customerId)}`);
    return result.customer ?? null;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  if (!await isVerifiedAdmin(request)) {
    return NextResponse.json({ error: "Admin authentication required." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  const url = new URL(request.url);
  const date = url.searchParams.get("date") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date) {
    return NextResponse.json({ error: "Provide a valid date in YYYY-MM-DD format." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  if (!process.env.SQUARE_ACCESS_TOKEN) {
    return NextResponse.json({ error: "Square is not configured. Set SQUARE_ACCESS_TOKEN." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const startAt = torontoMidnightUtc(date);
    const endAt = torontoMidnightUtc(nextDate(date));
    const [dailySquareBookings, roster] = await Promise.all([
      fetchBookings(startAt, endAt),
      getStaffRoster(ADMIN_LOCATION_ID),
    ]);
    const busyBookings = dailySquareBookings.filter(isBusyBooking);
    const squareBookings = dailySquareBookings.filter((booking) => {
      const startMs = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
      return !isBusyBooking(booking) && Number.isFinite(startMs) && startMs >= startAt.getTime() && startMs < endAt.getTime();
    });
    const busyWindowsByTeamMember = getBusyWindowsByTeamMember(busyBookings, startAt, endAt);
    const shifts = await fetchDailyStaffShifts(date, startAt, endAt, squareBookings, busyWindowsByTeamMember);
    const staffNameById = new Map(roster.map((member) => [member.teamMemberId, member.name]));
    const customerIds = Array.from(new Set(squareBookings.map((booking) => booking.customer_id).filter((id): id is string => Boolean(id))));
    const customers: [string, SquareCustomer | null][] = [];
    for (let index = 0; index < customerIds.length; index += 10) {
      const batch = await Promise.all(customerIds.slice(index, index + 10).map(async (id) => [id, await fetchCustomer(id)] as [string, SquareCustomer | null]));
      customers.push(...batch);
    }
    const customerById = new Map(customers);
    const checkedInAtById = await checkedInAtByBookingId(squareBookings.map((booking) => booking.id));

    const variationIndex = await extendVariationIndex(await loadVariationIndex(), segmentVariationIds(squareBookings));
    const resolvedSelections = new Map(squareBookings.map((booking) => [booking.id, resolveBookingSelection(booking, variationIndex)]));
    const variationNames = new Map<string, { name: string; priceCents?: number }>();
    const hasUnparsedCatalogServices = squareBookings.some((booking) =>
      !booking.seller_note?.includes(NO_SERVICE_MARKER) && booking.appointment_segments?.some((segment) =>
        segment.service_variation_id && !variationIndex.byVariationId.has(segment.service_variation_id) && !variationIndex.byAddonVariationId.has(segment.service_variation_id),
      ),
    );
    if (hasUnparsedCatalogServices) {
      try {
        let cursor: string | undefined;
        do {
          const query = new URLSearchParams({ types: "ITEM", limit: "100" });
          if (cursor) query.set("cursor", cursor);
          const catalog = await squareRequest<{ objects?: SquareCatalogItem[]; cursor?: string }>(`/catalog/list?${query}`);
          for (const item of catalog.objects ?? []) {
            for (const variation of item.item_data?.variations ?? []) {
              variationNames.set(variation.id, {
                name: `${item.item_data?.name ?? ""} ${variation.item_variation_data?.name ?? ""}`,
                priceCents: variation.item_variation_data?.price_money?.amount,
              });
            }
          }
          cursor = catalog.cursor;
        } while (cursor);
      } catch {
        variationNames.clear();
      }
    }

    const individualBookings = squareBookings.map((booking) => {
      const segments = booking.appointment_segments ?? [];
      const technicians = Array.from(new Set(segments.map((segment) => segment.team_member_id ? staffNameById.get(segment.team_member_id) : undefined)
        .filter((name): name is string => Boolean(name))));
      const parsed = resolvedSelections.get(booking.id) ?? { serviceIds: [], addOns: {} };
      const segmentSelections = booking.seller_note?.includes(NO_SERVICE_MARKER) ? [] : segments.flatMap((segment) =>
        segment.service_variation_id && !variationIndex.byVariationId.has(segment.service_variation_id) && !variationIndex.byAddonVariationId.has(segment.service_variation_id)
          ? [parseCatalogVariation(
            variationNames.get(segment.service_variation_id)?.name ?? "",
            variationNames.get(segment.service_variation_id)?.priceCents,
          )]
          : [],
      );
      const serviceSelection = {
        serviceIds: [...parsed.serviceIds, ...segmentSelections.flatMap((selection) => selection.serviceIds)
          .filter((serviceId, index, ids) => !parsed.serviceIds.includes(serviceId) && ids.indexOf(serviceId) === index)],
        addOns: Object.assign({}, ...segmentSelections.map((selection) => selection.addOns), parsed.addOns),
      };
      let segmentCursor = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
      const segmentTimeline = segments.map((segment, segmentIndex) => {
        const durationMinutes = Math.max(0, segment.duration_minutes ?? 0);
        const startAt = Number.isFinite(segmentCursor) ? new Date(segmentCursor).toISOString() : "";
        segmentCursor += durationMinutes * 60_000;
        const variationId = segment.service_variation_id;
        const variationRef = variationId ? variationIndex.byVariationId.get(variationId) : undefined;
        const addOnKey = variationId ? variationIndex.byAddonVariationId.get(variationId) : undefined;
        const catalogSelection = variationId && !variationRef && !addOnKey
          ? parseCatalogVariation(variationNames.get(variationId)?.name ?? "", variationNames.get(variationId)?.priceCents)
          : { serviceIds: [], addOns: {} };
        const serviceId = variationRef?.serviceId
          ?? catalogSelection.serviceIds[0]
          ?? (addOnKey ? parsed.serviceIds.find((id) => serviceById.get(id)?.addOn?.key === addOnKey) : undefined);
        const service = serviceId ? serviceById.get(serviceId) : undefined;
        const displayAddOn = variationRef?.addOnKey ?? catalogSelection.addOns[serviceId ?? ""] ?? addOnKey;
        const serviceLabel = service
          ? serviceDisplayNameWithAddOn(service, "en", displayAddOn)
          : variationNames.get(variationId ?? "")?.name || "Unmapped Square service";
        return {
          bookingId: booking.id,
          segmentIndex,
          startAt,
          durationMinutes,
          teamMemberId: segment.team_member_id ?? "",
          technician: segment.team_member_id ? staffNameById.get(segment.team_member_id) ?? "Unassigned" : "Unassigned",
          serviceLabel,
        };
      });
      const customer = booking.customer_id ? customerById.get(booking.customer_id) : null;
      const fullName = [customer?.given_name, customer?.family_name].filter(Boolean).join(" ");
      const groupMarker = booking.seller_note?.match(/Booking request ([^,]+), guest (\d+)\/(\d+)/);
      const extraGuests = Math.max(0, Number(groupMarker?.[3] ?? 1) - 1);
      // Fresha syncs use the shared block customer, so the real client lives in the seller note.
      const freshaClient = freshaClientFromSellerNote(booking.seller_note);
      return {
        id: booking.id,
        groupKey: groupMarker?.[1] ?? booking.id,
        guestIndex: Number(groupMarker?.[2] ?? 1),
        status: booking.seller_note?.match(/\[TUI_STATUS:(BOOKED|CHECKED_IN|IN_SERVICE|CHECKED_OUT)\]/)?.[1] ?? (booking.seller_note?.includes("[TUI_WALK_IN]") ? "WALK_IN_WAITING" : booking.seller_note?.includes("[TUI_CHECKED_IN:") || booking.seller_note?.includes("[TUI_CHECKED_IN]") ? "CHECKED_IN" : booking.status ?? "UNKNOWN"),
        arrivalAt: booking.seller_note?.match(/\[TUI_CHECKED_IN:(\d{4}-\d{2}-\d{2}T[^\]]+)\]/)?.[1] ?? null,
        checkedInAt: checkedInAtById.get(booking.id) ?? booking.seller_note?.match(/\[TUI_CHECKED_IN:(\d{4}-\d{2}-\d{2}T[^\]]+)\]/)?.[1] ?? null,
        queueAt: booking.seller_note?.match(/\[TUI_QUEUE_AT:(\d{4}-\d{2}-\d{2}T[^\]]+)\]/)?.[1] ?? null,
        startAt: booking.start_at ?? "",
        otherDateFrom: booking.seller_note?.match(/\[TUI_OTHER_DATE:(\d{4}-\d{2}-\d{2}T[^\]]+)\]/)?.[1] ?? null,
        customerName: `${freshaClient?.name || fullName || "Square customer"}${extraGuests ? ` + ${extraGuests} ${extraGuests === 1 ? "guest" : "guests"}` : ""}`,
        phone: freshaClient?.phone || customer?.phone_number || "",
        technician: technicians.join(", ") || "Unassigned",
        serviceIds: serviceSelection.serviceIds,
        addOns: serviceSelection.addOns,
        segments: segmentTimeline,
        sellerNote: booking.seller_note ?? "",
        customerNote: booking.customer_note ?? "",
        source: sourceFromNotes(booking.seller_note, booking.customer_note),
        durationMinutes: segments.reduce((sum, segment) => sum + (segment.duration_minutes ?? 0), 0),
        fresha: freshaClient ? { services: freshaClient.services, price: freshaClient.price, duration: freshaClient.duration } : null,
      };
    });
    const groupedBookings = new Map<string, typeof individualBookings>();
    for (const booking of individualBookings) {
      groupedBookings.set(booking.groupKey, [...(groupedBookings.get(booking.groupKey) ?? []), booking]);
    }
    let squareCheckouts = new Map<string, ReconciledCheckout>();
    try {
      squareCheckouts = await reconcileSquareCheckouts(
        groupSquareBookings(squareBookings),
        variationIndex,
        staffNameById,
        new Date(startAt.getTime() - 3 * 60 * 60 * 1000),
        new Date(endAt.getTime() + 12 * 60 * 60 * 1000),
      );
    } catch (error) {
      console.error("[v0] Square checkout reconciliation failed:", error instanceof Error ? error.message : error);
    }
    const bookings = Array.from(groupedBookings.values()).map((group) => {
      const guests = group.sort((left, right) => left.guestIndex - right.guestIndex);
      const squareCheckout = squareCheckouts.get(guests[0].id);
      return {
        id: guests[0].id,
        squareBookingIds: guests.map((guest) => guest.id),
        squarePayment: squareCheckout?.payment ?? null,
        status: squareCheckout ? "CHECKED_OUT" : guests.every((guest) => guest.status === guests[0].status) ? guests[0].status : "MIXED",
        arrivalAt: guests.map((guest) => guest.arrivalAt).find((value) => value) ?? null,
        checkedInAt: guests.every((guest) => guest.checkedInAt) ? guests.map((guest) => guest.checkedInAt!).sort()[0] : null,
        startAt: guests[0].startAt,
        otherDateFrom: guests.map((guest) => guest.otherDateFrom).find((value) => value) ?? null,
        customerName: guests[0].customerName,
        phone: guests[0].phone,
        source: guests.some((guest) => guest.source === "fresha") ? "fresha" : "direct",
        technicians: Array.from(new Set(guests.flatMap((guest) => guest.technician.split(", ")))),
        serviceIds: guests.map((guest) => guest.serviceIds),
        addOns: guests.map((guest) => guest.addOns),
        segments: guests.flatMap((guest) => guest.segments),
        guestNames: guests.map((guest) => guest.customerName),
        guestPhones: guests.map((guest) => guest.phone),
        durationMinutes: guests.reduce((sum, guest) => sum + guest.durationMinutes, 0),
      };
    }).sort((left, right) => left.startAt.localeCompare(right.startAt));

    const shiftsIncludingAppointments: StaffShiftsMap = { ...shifts };
    for (const booking of bookings) {
      const timestamp = Date.parse(booking.startAt);
      if (booking.otherDateFrom || !Number.isFinite(timestamp) || booking.durationMinutes <= 0) continue;
      const startMinute = torontoMinute(timestamp);
      const endMinute = Math.min(24 * 60, startMinute + booking.durationMinutes);
      for (const name of booking.technicians) {
        if (!shiftsIncludingAppointments[name] || endMinute <= startMinute) continue;
        shiftsIncludingAppointments[name] = mergeShiftWindows([
          ...shiftsIncludingAppointments[name],
          { startMinute, endMinute },
        ]);
      }
    }
    for (const member of roster) {
      const memberShifts = shiftsIncludingAppointments[member.name];
      if (!memberShifts) continue;
      shiftsIncludingAppointments[member.name] = subtractBusyFromShifts(
        memberShifts,
        busyWindowsByTeamMember.get(member.teamMemberId) ?? [],
      );
    }

    const session = await verifyAdminSession(request);
    const isStaff = session?.role === "staff";
    const visibleBookings = isStaff ? bookings.filter((booking) => booking.technicians.includes(session.name)) : bookings;
    const visibleStaff = isStaff ? roster.filter((member) => member.name === session.name) : roster;
    const visibleShifts = Object.fromEntries(
      Object.entries(shiftsIncludingAppointments).filter(([name]) => visibleStaff.some((member) => member.name === name))
    );
  return NextResponse.json({ bookings: visibleBookings, date, locationId: ADMIN_LOCATION_ID, staff: visibleStaff, shifts: visibleShifts }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to load Square appointments.";
    return NextResponse.json({ error: message }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export async function PATCH(request: Request) {
  if (!await isVerifiedAdmin(request)) {
    return NextResponse.json({ error: "Admin authentication required." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!process.env.SQUARE_ACCESS_TOKEN) {
    return NextResponse.json({ error: "Square is not configured." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const body = await request.json().catch(() => null);
  const bookingId = typeof body?.bookingId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(body.bookingId) ? body.bookingId : "";
  const teamMemberId = typeof body?.teamMemberId === "string" ? body.teamMemberId : "";
  const status = typeof body?.status === "string" && ["BOOKED", "CHECKED_IN", "IN_SERVICE", "CHECKED_OUT"].includes(body.status) ? body.status : "";
  const roster = await getStaffRoster(ADMIN_LOCATION_ID);
  const targetMember = roster.find((member) => member.teamMemberId === teamMemberId);
  const shouldAssign = Boolean(teamMemberId && targetMember);
  const hasServiceSelection = Array.isArray(body?.serviceIds);
  const serviceIds = hasServiceSelection && body.serviceIds.every((id: unknown) => typeof id === "string" && serviceById.has(id)) ? body.serviceIds as string[] : null;
  const addOnsInput = body?.addOns && typeof body.addOns === "object" && !Array.isArray(body.addOns) ? body.addOns as Record<string, unknown> : {};
  const addOns: Record<string, ServiceAddOnKey> = {};
  for (const [serviceId, addOnKey] of Object.entries(addOnsInput)) {
    const service = serviceById.get(serviceId);
    if (!serviceIds?.includes(serviceId) || !service?.addOn || addOnKey !== service.addOn.key) {
      return NextResponse.json({ error: "Choose valid services and add-ons." }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    addOns[serviceId] = service.addOn.key;
  }
  const shouldUpdateServices = hasServiceSelection && Boolean(serviceIds);
  const session = await verifyAdminSession(request);
  const staffMember = session?.role === "staff" ? roster.find((member) => member.name === session.name) : undefined;
  if (session?.role === "staff" && (teamMemberId || hasServiceSelection || status === "CHECKED_OUT" || !staffMember)) {
    return NextResponse.json({ error: "Technicians can only update the status of their own appointments." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  if (!bookingId || (!status && !shouldAssign && !shouldUpdateServices) || (teamMemberId && !shouldAssign) || (hasServiceSelection && !serviceIds)) {
    return NextResponse.json({ error: "Choose a valid appointment, technician, or status." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  try {
    const current = await squareRequest<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(bookingId)}`);
    if (!current.booking || typeof current.booking.version !== "number") {
      return NextResponse.json({ error: "Appointment could not be found." }, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    if (staffMember && !(current.booking.appointment_segments ?? []).some((segment) => segment.team_member_id === staffMember.teamMemberId)) {
      return NextResponse.json({ error: "Technicians can only update their own appointments." }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    if (shouldAssign && !current.booking.appointment_segments?.length) {
      return NextResponse.json({ error: "This appointment has no assignable service segments." }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    const bookingStartMs = current.booking.start_at ? Date.parse(current.booking.start_at) : Number.NaN;
    const currentSegments = current.booking.appointment_segments ?? [];
    const plannedDuration = shouldUpdateServices && serviceIds
      ? serviceIds.reduce((sum, id) => { const service = serviceById.get(id); return sum + (service ? selectedServiceDuration(service, addOns[id]) : 0); }, 0)
      : currentSegments.reduce((sum, segment) => sum + (segment.duration_minutes ?? 0), 0);
    if ((shouldAssign || shouldUpdateServices) && !Number.isFinite(bookingStartMs)) {
      return NextResponse.json({ error: "Square did not return the appointment start time; refresh and try again." }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    if (shouldUpdateServices && current.booking.start_at && plannedDuration > 0 && !isWithinBusinessHours(current.booking.start_at, plannedDuration)) {
      return NextResponse.json({ error: "The updated services would extend beyond the salon's business hours." }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }

    let nextSegments = currentSegments as AppointmentSegment[];
    if (shouldAssign) nextSegments = currentSegments.map((segment) => ({ ...segment, team_member_id: teamMemberId })) as AppointmentSegment[];
    const patch: Record<string, unknown> = {
      version: current.booking.version,
      ...(current.booking.start_at ? { start_at: current.booking.start_at } : {}),
    };
    if (shouldUpdateServices && serviceIds) {
      const lines = serviceIds.map((id) => {
        const service = serviceById.get(id)!;
        return `${serviceDisplayNameWithAddOn(service, "en", addOns[id])} — $${selectedServicePrice(service, addOns[id])} (${selectedServiceDuration(service, addOns[id])} min)`;
      });
      const serviceNote = `Services: ${lines.join("; ")}. Total ${plannedDuration} min.`;
      const oldNote = current.booking.seller_note ?? "";
      const updatedNote = /Services:[\s\S]+?\. Total \d+ min\./.test(oldNote)
        ? oldNote.replace(/Services:[\s\S]+?\. Total \d+ min\./, serviceNote)
        : `${oldNote} ${serviceNote}`.trim();
      patch.seller_note = updatedNote.slice(0, 500);
      if (currentSegments.length === 0) {
        return NextResponse.json({ error: "This appointment has no service segments to update." }, { status: 400, headers: { "Cache-Control": "no-store" } });
      }
      const fallbackTeamMemberId = shouldAssign ? teamMemberId : currentSegments.find((segment) => segment.team_member_id)?.team_member_id;
      if (!fallbackTeamMemberId) {
        return NextResponse.json({ error: "Assign a technician before changing services." }, { status: 400, headers: { "Cache-Control": "no-store" } });
      }
      try {
        const rebuiltSegments = buildGuestSegments(serviceIds, addOns, await getServiceVariationLinks(), fallbackTeamMemberId);
        nextSegments = shouldAssign
          ? rebuiltSegments.map((segment) => ({ ...segment, team_member_id: teamMemberId }))
          : preserveSegmentTeamAssignments(rebuiltSegments, currentSegments, fallbackTeamMemberId);
      } catch (error) {
        if (!(error instanceof SegmentMappingError)) throw error;
        return NextResponse.json({ error: error.message }, { status: 502, headers: { "Cache-Control": "no-store" } });
      }
    }

    if (shouldAssign || shouldUpdateServices) {
      let segmentStartMs = bookingStartMs;
      for (let index = 0; index < nextSegments.length; index += 1) {
        const segment = nextSegments[index];
        const durationMinutes = segment.duration_minutes;
        const member = roster.find((item) => item.teamMemberId === segment.team_member_id);
        if (member && durationMinutes > 0) {
          const assignmentChanged = currentSegments[index]?.team_member_id !== segment.team_member_id;
          const free = await isStaffFree(ADMIN_LOCATION_ID, member, segmentStartMs, durationMinutes, {
            excludeBookingIds: [bookingId],
            checkSquareAvailability: assignmentChanged && segmentStartMs === bookingStartMs,
          });
          if (!free) {
            return NextResponse.json({ error: `${member.name} is not available for this ${durationMinutes} min service segment (existing booking, day off, or blocked time in Square).` }, { status: 409, headers: { "Cache-Control": "no-store" } });
          }
        }
        segmentStartMs += durationMinutes * 60_000;
      }
      patch.appointment_segments = nextSegments;
    }
    if (status) {
      const marker = `[TUI_STATUS:${status}]`;
      let note = (current.booking.seller_note ?? "").replace(/\s?\[TUI_STATUS:(?:BOOKED|CHECKED_IN|IN_SERVICE|CHECKED_OUT)\]/g, "").trim();
      if (status === "CHECKED_IN" && !note.includes("[TUI_CHECKED_IN")) note = `${note} [TUI_CHECKED_IN:${new Date().toISOString()}]`.trim();
      if (status === "BOOKED") note = note.replace(/\s?\[TUI_CHECKED_IN(?::[^\]]+)?\]/g, "").trim();
      note = `${note.slice(0, Math.max(0, 500 - marker.length - 1)).trim()} ${marker}`.trim();
      patch.seller_note = note;
    }
    const result = await squareRequest<{ booking: SquareBooking }>(`/bookings/${encodeURIComponent(bookingId)}`, "PUT", { booking: patch });
    await bumpSquareSyncVersion("booking.updated.admin").catch((error) => console.error("[v0] Admin booking update was not broadcast:", error instanceof Error ? error.message : error));
    if (shouldAssign || shouldUpdateServices) {
      const returnedStartMs = result.booking.start_at ? Date.parse(result.booking.start_at) : Number.NaN;
      const returnedSegments = result.booking.appointment_segments ?? [];
      const segmentsMatch = returnedSegments.length === nextSegments.length && nextSegments.every((segment, index) =>
        returnedSegments[index]?.service_variation_id === segment.service_variation_id
        && returnedSegments[index]?.duration_minutes === segment.duration_minutes
        && returnedSegments[index]?.team_member_id === segment.team_member_id,
      );
      if (returnedStartMs !== bookingStartMs || !segmentsMatch) {
        return NextResponse.json({ error: "Square returned a different appointment time or service assignment. Refresh the schedule to load the current Square booking." }, { status: 502, headers: { "Cache-Control": "no-store" } });
      }
    }
    return NextResponse.json({ success: true, squareBookingId: result.booking.id, version: result.booking.version }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update appointment.";
    return NextResponse.json({ error: message }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export async function POST(request: Request) {
  const session = await verifyAdminSession(request);
  if (!session) {
    return NextResponse.json({ error: "Admin authentication required." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (session.role !== "owner") {
    return NextResponse.json({ error: "Owner access is required to check in appointments." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }

  const body = await request.json().catch(() => null);
  const bookingIds = Array.isArray(body?.bookingIds) ? body.bookingIds : typeof body?.bookingId === "string" ? [body.bookingId] : [];
  if (bookingIds.length < 1 || bookingIds.length > 10 || bookingIds.some((id: unknown) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(id))) {
    return NextResponse.json({ error: "Choose one or more valid appointments." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const results = [];
    for (const bookingId of Array.from(new Set(bookingIds as string[]))) {
      results.push(await executeOwnerCheckIn(bookingId));
    }
    return NextResponse.json({ success: true, checkIns: results }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to check in appointment.";
    return NextResponse.json({ error: message }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
