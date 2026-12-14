import { createHash } from "node:crypto";
import { SQUARE_API_VERSION, SQUARE_TEAM_MEMBER_IDS } from "@/data/squareConfig";
import { buildFreshaSyncMarker, isFreshaSyncMarker } from "@/data/freshaLoopGuard";

const SQUARE_PRODUCTION_URL = "https://connect.squareup.com/v2";
const SQUARE_SANDBOX_URL = "https://connect.squareupsandbox.com/v2";
const INACTIVE = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "NO_SHOW", "COMPLETED"]);

export function maskId(value: string | null | undefined) {
  if (!value) return null;
  return value.length <= 6 ? "***" : `${value.slice(0, 2)}***${value.slice(-4)}`;
}

function logSquare(event: string, details: Record<string, unknown>) {
  console.info(JSON.stringify({ service: "fresha-square", event, ...details }));
}

export class FreshaSquareError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "FreshaSquareError";
  }
}

function squareUrl() {
  const environment = process.env.SQUARE_ENVIRONMENT?.trim();
  if (environment !== "sandbox" && environment !== "production") {
    throw new FreshaSquareError("SQUARE_ENVIRONMENT must be set to sandbox or production.");
  }
  return environment === "sandbox" ? SQUARE_SANDBOX_URL : SQUARE_PRODUCTION_URL;
}

function squareTeamMap(): Record<string, string> {
  const mapping: Record<string, string> = { ...SQUARE_TEAM_MEMBER_IDS };
  const raw = process.env.SQUARE_TEAM_MAP_JSON;
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new FreshaSquareError("SQUARE_TEAM_MAP_JSON must be valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new FreshaSquareError("SQUARE_TEAM_MAP_JSON must be a JSON object of technician names to Square team member IDs.");
    for (const [name, id] of Object.entries(parsed)) {
      if (typeof id !== "string" || !id.trim()) throw new FreshaSquareError(`Square team member mapping for ${name} must be a non-empty string.`);
      mapping[name] = id.trim();
    }
  }
  return mapping;
}

export function squareTeamMemberId(technician: string) {
  const mapping = squareTeamMap();
  const key = Object.keys(mapping).find((name) => name.toLowerCase() === technician.toLowerCase());
  if (!key) {
    logSquare("team_member_unmapped", { technician, knownTechnicians: Object.keys(mapping) });
    throw new FreshaSquareError(`No Square team member mapping exists for ${technician}.`);
  }
  logSquare("team_member_resolved", { technician: key, teamMemberId: maskId(mapping[key]), source: process.env.SQUARE_TEAM_MAP_JSON ? "SQUARE_TEAM_MAP_JSON+defaults" : "defaults" });
  return mapping[key];
}

async function squareRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = process.env.SQUARE_ACCESS_TOKEN?.trim();
  if (!token) throw new FreshaSquareError("SQUARE_ACCESS_TOKEN is not configured.");
  const method = init.method ?? "GET";
  const logPath = path.split("?")[0].replace(/\/bookings\/[^/]+/, "/bookings/:id");
  const started = Date.now();
  const response = await fetch(`${squareUrl()}${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      "Square-Version": SQUARE_API_VERSION,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  const result = await response.json().catch(() => ({})) as { errors?: { detail?: string; code?: string }[] } & T;
  if (!response.ok) {
    const detail = result.errors?.map((error) => error.detail || error.code).filter(Boolean).join("; ");
    const code = result.errors?.find((error) => error.code)?.code;
    logSquare("square_api_error", {
      method,
      path: logPath,
      status: response.status,
      environment: process.env.SQUARE_ENVIRONMENT?.trim(),
      ms: Date.now() - started,
      errors: result.errors?.map((error) => ({ code: error.code, detail: error.detail?.slice(0, 300) })),
      hint: response.status === 401
        ? "SQUARE_ACCESS_TOKEN is invalid, expired, or belongs to the other SQUARE_ENVIRONMENT."
        : response.status === 403
          ? "The Square token lacks APPOINTMENTS_READ/APPOINTMENTS_WRITE (or APPOINTMENTS_ALL_*) permissions."
          : response.status === 404
            ? "Check SQUARE_LOCATION_ID, team member IDs, and the block customer/service variation IDs for this Square account."
            : undefined,
    });
    throw new FreshaSquareError(detail || `Square API returned HTTP ${response.status}.`, response.status, code);
  }
  logSquare("square_api_ok", { method, path: logPath, status: response.status, ms: Date.now() - started });
  return result;
}

type SquareBooking = {
  id: string;
  version?: number;
  status?: string;
  start_at?: string;
  seller_note?: string;
  appointment_segments?: Array<{ duration_minutes?: number; team_member_id?: string }>;
};

async function getSquareBooking(bookingId: string) {
  const encodedId = encodeURIComponent(bookingId);
  const response = await squareRequest<{ booking?: SquareBooking }>(`/bookings/${encodedId}`);
  return response.booking ?? null;
}

function idempotencyKey(...parts: string[]) {
  return `fresha-${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 48)}`;
}

function squareTimeRange(startAt: string, durationMinutes: number) {
  const startMs = Date.parse(startAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    throw new FreshaSquareError("The appointment start time or duration is invalid.");
  }
  return { startMs, endMs: startMs + durationMinutes * 60_000 };
}

async function findBookings(input: {
  teamMemberId: string;
  startAt: string;
  durationMinutes: number;
}) {
  const locationId = process.env.SQUARE_LOCATION_ID?.trim();
  if (!locationId) throw new FreshaSquareError("SQUARE_LOCATION_ID is not configured.");
  const { startMs, endMs } = squareTimeRange(input.startAt, input.durationMinutes);
  const params = new URLSearchParams({
    location_id: locationId,
    team_member_id: input.teamMemberId,
    start_at_min: new Date(startMs - 12 * 60 * 60_000).toISOString(),
    start_at_max: new Date(endMs).toISOString(),
    limit: "100",
  });
  const bookings: SquareBooking[] = [];
  let cursor: string | undefined;
  do {
    if (cursor) params.set("cursor", cursor);
    const response = await squareRequest<{ bookings?: SquareBooking[]; cursor?: string }>(`/bookings?${params.toString()}`);
    bookings.push(...(response.bookings ?? []));
    cursor = response.cursor;
  } while (cursor);
  logSquare("bookings_listed", {
    teamMemberId: maskId(input.teamMemberId),
    windowStart: params.get("start_at_min"),
    windowEnd: params.get("start_at_max"),
    count: bookings.length,
    active: bookings.filter((booking) => !booking.status || !INACTIVE.has(booking.status)).length,
  });
  return { bookings, startMs, endMs };
}

export async function createFreshaSquareBooking(input: {
  eventKey: string;
  eventType: "BOOKING_CREATED" | "BOOKING_RESCHEDULED";
  technician: string;
  startAt: string;
  durationMinutes: number;
  bookingReference: string | null;
}) {
  const locationId = process.env.SQUARE_LOCATION_ID?.trim();
  const customerId = process.env.SQUARE_FRESHA_BLOCK_CUSTOMER_ID?.trim();
  const serviceVariationId = process.env.SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID?.trim();
  if (!locationId) throw new FreshaSquareError("SQUARE_LOCATION_ID is not configured.");
  if (!customerId) throw new FreshaSquareError("SQUARE_FRESHA_BLOCK_CUSTOMER_ID is not configured.");
  if (!serviceVariationId) throw new FreshaSquareError("SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID is not configured.");
  logSquare("create_block_started", {
    eventKey: input.eventKey.slice(0, 48),
    eventType: input.eventType,
    technician: input.technician,
    startAt: input.startAt,
    durationMinutes: input.durationMinutes,
    environment: process.env.SQUARE_ENVIRONMENT?.trim(),
    locationId: maskId(locationId),
    customerId: maskId(customerId),
    serviceVariationId: maskId(serviceVariationId),
  });

  const teamMemberId = squareTeamMemberId(input.technician);
  const { bookings, startMs, endMs } = await findBookings({
    teamMemberId,
    startAt: input.startAt,
    durationMinutes: input.durationMinutes,
  });
  for (const booking of bookings) {
    if (!booking.id || (booking.status && INACTIVE.has(booking.status))) continue;
    let segmentStart = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
    if (!Number.isFinite(segmentStart)) continue;
    for (const segment of booking.appointment_segments ?? []) {
      const segmentEnd = segmentStart + (segment.duration_minutes ?? 0) * 60_000;
      if (segment.team_member_id === teamMemberId && segmentEnd > startMs && segmentStart < endMs) {
        const alreadySynced = isFreshaSyncMarker(booking.seller_note, input.bookingReference, input.eventKey);
        logSquare(alreadySynced ? "create_block_skipped_already_synced" : "create_block_skipped_slot_occupied", {
          eventKey: input.eventKey.slice(0, 48),
          conflictingBookingId: booking.id,
          conflictingStatus: booking.status ?? null,
          conflictingStartAt: new Date(segmentStart).toISOString(),
          conflictingDurationMinutes: segment.duration_minutes ?? null,
          conflictingIsFreshaBlock: isFreshaSyncMarker(booking.seller_note),
          requestedStartAt: input.startAt,
          requestedDurationMinutes: input.durationMinutes,
        });
        return { created: false as const, bookingId: alreadySynced ? booking.id : null, occupied: !alreadySynced };
      }
      segmentStart = segmentEnd;
    }
  }

  const result = await squareRequest<{ booking?: { id?: string } }>("/bookings", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: idempotencyKey(input.eventKey),
      booking: {
        location_id: locationId,
        customer_id: customerId,
        start_at: input.startAt,
        appointment_segments: [{
          duration_minutes: input.durationMinutes,
          service_variation_id: serviceVariationId,
          team_member_id: teamMemberId,
        }],
        seller_note: buildFreshaSyncMarker(input).slice(0, 500),
      },
    }),
  });
  logSquare("create_block_succeeded", {
    eventKey: input.eventKey.slice(0, 48),
    squareBookingId: result.booking?.id ?? null,
    technician: input.technician,
    startAt: input.startAt,
    durationMinutes: input.durationMinutes,
  });
  if (!result.booking?.id) logSquare("create_block_missing_id", { eventKey: input.eventKey.slice(0, 48) });
  return { created: true as const, bookingId: result.booking?.id ?? null, occupied: false };
}

export async function cancelFreshaSquareBooking(input: {
  eventKey: string;
  bookingReference: string | null;
  squareBookingId: string | null;
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
}) {
  let booking: SquareBooking | null = null;
  if (input.squareBookingId) {
    try {
      booking = await getSquareBooking(input.squareBookingId);
    } catch (error) {
      if (!(error instanceof FreshaSquareError) || error.status !== 404) throw error;
    }
    if (!booking) return { cancelled: false as const, alreadyMissing: true as const, bookingId: input.squareBookingId };
    if (!isFreshaSyncMarker(booking.seller_note, input.bookingReference)) {
      return { cancelled: false as const, alreadyMissing: false as const, notOwned: true as const, bookingId: booking.id };
    }
  } else if (input.technician && input.startAt) {
    const teamMemberId = squareTeamMemberId(input.technician);
    const { bookings, startMs } = await findBookings({
      teamMemberId,
      startAt: input.startAt,
      durationMinutes: input.durationMinutes ?? 15,
    });
    const matching = bookings.filter((candidate) => {
      if (!candidate.id || (candidate.status && INACTIVE.has(candidate.status))) return false;
      if (!isFreshaSyncMarker(candidate.seller_note, input.bookingReference)) return false;
      let segmentStart = candidate.start_at ? Date.parse(candidate.start_at) : Number.NaN;
      for (const segment of candidate.appointment_segments ?? []) {
        if (segment.team_member_id === teamMemberId && Math.abs(segmentStart - startMs) <= 60_000) return true;
        segmentStart += (segment.duration_minutes ?? 0) * 60_000;
      }
      return false;
    });
    if (matching.length > 1) return { cancelled: false as const, alreadyMissing: false as const, ambiguous: true as const, bookingId: null };
    booking = matching[0] ?? null;
    if (!booking) return { cancelled: false as const, alreadyMissing: true as const, bookingId: null };
  } else {
    return { cancelled: false as const, alreadyMissing: true as const, bookingId: null };
  }

  if (!booking || !booking.id) return { cancelled: false as const, alreadyMissing: true as const, bookingId: null };
  if (booking.status && INACTIVE.has(booking.status)) {
    return { cancelled: false as const, alreadyMissing: true as const, bookingId: booking.id };
  }

  if (!Number.isInteger(booking.version) || booking.version! < 1) {
    throw new FreshaSquareError("Square did not return a valid booking version for cancellation.");
  }
  const cancel = (version: number) => squareRequest<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(booking!.id!)}/cancel`, {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: idempotencyKey(input.eventKey, booking!.id!, String(version)),
      booking_version: version,
    }),
  });

  try {
    await cancel(booking.version!);
  } catch (error) {
    if (!(error instanceof FreshaSquareError)) throw error;
    if (error.status === 404) return { cancelled: false as const, alreadyMissing: true as const, bookingId: booking.id };
    if (error.status !== 409 && error.code !== "VERSION_MISMATCH") throw error;
    const latest = await getSquareBooking(booking.id);
    if (!latest) return { cancelled: false as const, alreadyMissing: true as const, bookingId: booking.id };
    if (!isFreshaSyncMarker(latest.seller_note, input.bookingReference)) {
      return { cancelled: false as const, alreadyMissing: false as const, notOwned: true as const, bookingId: latest.id };
    }
    if (latest.status && INACTIVE.has(latest.status)) {
      return { cancelled: false as const, alreadyMissing: true as const, bookingId: latest.id };
    }
    if (!Number.isInteger(latest.version) || latest.version! < 1) {
      throw new FreshaSquareError("Square did not return a valid booking version after refresh.");
    }
    await cancel(latest.version!);
  }
  return { cancelled: true as const, alreadyMissing: false as const, bookingId: booking.id };
}
