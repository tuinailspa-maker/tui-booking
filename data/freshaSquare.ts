import { createHash } from "node:crypto";
import { SQUARE_API_VERSION, SQUARE_TEAM_MEMBER_IDS } from "@/data/squareConfig";

const SQUARE_PRODUCTION_URL = "https://connect.squareup.com/v2";
const SQUARE_SANDBOX_URL = "https://connect.squareupsandbox.com/v2";
const CANCELLED = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "NO_SHOW"]);

export class FreshaSquareError extends Error {}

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
  if (!key) throw new FreshaSquareError(`No Square team member mapping exists for ${technician}.`);
  return mapping[key];
}

async function squareRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = process.env.SQUARE_ACCESS_TOKEN?.trim();
  if (!token) throw new FreshaSquareError("SQUARE_ACCESS_TOKEN is not configured.");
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
    throw new FreshaSquareError(detail || `Square API returned HTTP ${response.status}.`);
  }
  return result;
}

export async function createFreshaSquareBooking(input: {
  eventKey: string;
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

  const teamMemberId = squareTeamMemberId(input.technician);
  const startMs = Date.parse(input.startAt);
  const endMs = startMs + input.durationMinutes * 60_000;
  const params = new URLSearchParams({
    location_id: locationId,
    team_member_id: teamMemberId,
    start_at_min: new Date(startMs - 12 * 60 * 60_000).toISOString(),
    start_at_max: new Date(endMs).toISOString(),
    limit: "100",
  });
  let cursor: string | undefined;
  do {
    if (cursor) params.set("cursor", cursor);
    const response = await squareRequest<{ bookings?: Array<{
      id: string;
      status?: string;
      start_at?: string;
      appointment_segments?: Array<{ duration_minutes?: number; team_member_id?: string }>;
    }>; cursor?: string }>(`/bookings?${params.toString()}`);
    for (const booking of response.bookings ?? []) {
      if (booking.status && CANCELLED.has(booking.status)) continue;
      let segmentStart = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
      if (!Number.isFinite(segmentStart)) continue;
      for (const segment of booking.appointment_segments ?? []) {
        const segmentEnd = segmentStart + (segment.duration_minutes ?? 0) * 60_000;
        if (segment.team_member_id === teamMemberId && segmentEnd > startMs && segmentStart < endMs) {
          return { created: false as const, bookingId: booking.id };
        }
        segmentStart = segmentEnd;
      }
    }
    cursor = response.cursor;
  } while (cursor);

  const note = `[Fresha Sync] Blocked via email${input.bookingReference ? ` · ${input.bookingReference}` : ""}`;
  const idempotencyKey = `fresha-${createHash("sha256").update(input.eventKey).digest("hex").slice(0, 40)}`;
  const result = await squareRequest<{ booking?: { id?: string } }>("/bookings", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: idempotencyKey,
      booking: {
        location_id: locationId,
        customer_id: customerId,
        start_at: input.startAt,
        appointment_segments: [{
          duration_minutes: input.durationMinutes,
          service_variation_id: serviceVariationId,
          team_member_id: teamMemberId,
        }],
        seller_note: note.slice(0, 500),
      },
    }),
  });
  return { created: true as const, bookingId: result.booking?.id ?? null };
}
