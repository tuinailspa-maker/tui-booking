import { createHash } from "node:crypto";
import { SQUARE_API_VERSION, SQUARE_TEAM_MEMBER_IDS } from "@/data/squareConfig";
import { isJennyShiftColumn, JENNY_SHIFT_COLUMNS } from "@/data/freshaShift";
import { buildFreshaSellerNote, isFreshaSyncMarker } from "@/data/freshaLoopGuard";
import { maskContact, maskName, type FreshaCustomer, type FreshaService } from "@/data/freshaBookingDetails";
import { getServiceVariationLinks, type SquareServiceVariation } from "@/data/squareVariations";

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

/** "OPTION 1", "Option-1", "option  1" all normalize to "option 1". */
export function normalizeTechnicianName(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function envTeamMap(): Record<string, string> {
  const mapping: Record<string, string> = {};
  const raw = process.env.SQUARE_TEAM_MAP_JSON;
  if (!raw) return mapping;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FreshaSquareError("SQUARE_TEAM_MAP_JSON must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new FreshaSquareError("SQUARE_TEAM_MAP_JSON must be a JSON object of technician names to Square team member IDs.");
  for (const [name, id] of Object.entries(parsed)) {
    if (typeof id !== "string" || !id.trim()) throw new FreshaSquareError(`Square team member mapping for ${name} must be a non-empty string.`);
    mapping[normalizeTechnicianName(name)] = id.trim();
  }
  return mapping;
}

type LiveTeamMember = { id: string; fullName: string; givenName: string };
const LIVE_TEAM_TTL_MS = 5 * 60_000;
let liveTeamCache: { locationId: string; fetchedAt: number; members: LiveTeamMember[] } | null = null;

/** ACTIVE Square team members at SQUARE_LOCATION_ID, cached briefly. Returns null when Square is unreachable. */
async function liveTeamMembers(): Promise<LiveTeamMember[] | null> {
  const locationId = process.env.SQUARE_LOCATION_ID?.trim();
  if (!locationId) return null;
  if (liveTeamCache && liveTeamCache.locationId === locationId && Date.now() - liveTeamCache.fetchedAt < LIVE_TEAM_TTL_MS) return liveTeamCache.members;
  try {
    const members: LiveTeamMember[] = [];
    let cursor: string | undefined;
    do {
      const data = await squareRequest<{ team_members?: { id?: string; given_name?: string; family_name?: string }[]; cursor?: string }>("/team-members/search", {
        method: "POST",
        body: JSON.stringify({ query: { filter: { location_ids: [locationId], status: "ACTIVE" } }, limit: 200, ...(cursor ? { cursor } : {}) }),
      });
      for (const member of data.team_members ?? []) {
        if (!member.id) continue;
        const givenName = member.given_name?.trim() ?? "";
        members.push({ id: member.id, givenName, fullName: [givenName, member.family_name?.trim()].filter(Boolean).join(" ") });
      }
      cursor = data.cursor;
    } while (cursor);
    liveTeamCache = { locationId, fetchedAt: Date.now(), members };
    logSquare("team_members_fetched", { locationId: maskId(locationId), count: members.length });
    return members;
  } catch (error) {
    logSquare("team_members_fetch_failed", { locationId: maskId(locationId), error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    return liveTeamCache?.locationId === locationId ? liveTeamCache.members : null;
  }
}

/** Column every new Fresha hold lands on; the manager drags it to the real technician on Square POS. */
export function freshaHoldTechnician() {
  return process.env.FRESHA_HOLD_TECHNICIAN?.trim() || "Option 1";
}

/**
 * Resolves a Fresha technician name to a Square team_member_id.
 * Priority: SQUARE_TEAM_MAP_JSON > live Square team member whose name matches
 * (e.g. "OPTION 1" / "OPTION 2") > static ids in data/squareConfig.ts.
 */
export async function squareTeamMemberId(technician: string) {
  const wanted = normalizeTechnicianName(technician);
  const staticEntry = Object.entries(SQUARE_TEAM_MEMBER_IDS).find(([name]) => normalizeTechnicianName(name) === wanted);
  const envId = envTeamMap()[wanted];
  const live = await liveTeamMembers();
  const liveMatches = live?.filter((member) => normalizeTechnicianName(member.fullName) === wanted) ?? [];
  const liveGivenMatches = liveMatches.length ? [] : live?.filter((member) => normalizeTechnicianName(member.givenName) === wanted) ?? [];
  const liveCandidates = liveMatches.length ? liveMatches : liveGivenMatches;
  const liveId = liveCandidates.length === 1 ? liveCandidates[0].id : null;

  let teamMemberId: string | null = null;
  let source: "SQUARE_TEAM_MAP_JSON" | "square_team_members_api" | "squareConfig_default" | "none" = "none";
  if (envId) [teamMemberId, source] = [envId, "SQUARE_TEAM_MAP_JSON"];
  else if (liveId) [teamMemberId, source] = [liveId, "square_team_members_api"];
  else if (staticEntry) [teamMemberId, source] = [staticEntry[1], "squareConfig_default"];

  const details = {
    technician,
    normalized: wanted,
    canonical: staticEntry?.[0] ?? null,
    teamMemberId: maskId(teamMemberId),
    source,
    envId: maskId(envId),
    liveId: maskId(liveId),
    liveMatchCount: liveCandidates.length,
    staticId: maskId(staticEntry?.[1]),
    liveLookup: live ? "ok" : "unavailable",
    activeAtLocation: live && teamMemberId ? live.some((member) => member.id === teamMemberId) : null,
  };

  if (!teamMemberId) {
    logSquare("team_member_unmapped", { ...details, knownTechnicians: Object.keys(SQUARE_TEAM_MEMBER_IDS), liveNames: live?.map((member) => member.fullName).slice(0, 30) ?? null });
    throw new FreshaSquareError(`No Square team member mapping exists for ${technician}.`);
  }
  if (liveCandidates.length > 1) logSquare("team_member_ambiguous_live_name", { ...details, liveIds: liveCandidates.map((member) => maskId(member.id)) });
  if (liveId && staticEntry && liveId !== staticEntry[1]) logSquare("team_member_static_mismatch", details);
  if (details.activeAtLocation === false) logSquare("team_member_not_active_at_location", { ...details, hint: "This team_member_id is not an ACTIVE member at SQUARE_LOCATION_ID; Square will reject the booking." });
  logSquare("team_member_resolved", details);
  return teamMemberId;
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
  const result = await response.json().catch(() => ({})) as { errors?: { detail?: string; code?: string; category?: string; field?: string }[] } & T;
  if (!response.ok) {
    const errors = result.errors?.map((error) => ({ category: error.category ?? null, code: error.code ?? null, field: error.field ?? null, detail: error.detail?.slice(0, 300) ?? null })) ?? [];
    const detail = errors.map((error) => `${error.detail || error.code}${error.field ? ` (field: ${error.field})` : ""}`).filter(Boolean).join("; ");
    const code = errors.find((error) => error.code)?.code ?? undefined;
    const emptyField = errors.some((error) => error.code === "MISSING_REQUIRED_PARAMETER" && !error.field);
    logSquare("square_api_error", {
      method,
      path: logPath,
      status: response.status,
      environment: process.env.SQUARE_ENVIRONMENT?.trim(),
      ms: Date.now() - started,
      errors,
      hint: response.status === 401
        ? "SQUARE_ACCESS_TOKEN is invalid, revoked, expired, or belongs to the other SQUARE_ENVIRONMENT. Generate a new production access token in the Square Developer Dashboard."
        : response.status === 403
          ? "The Square token lacks APPOINTMENTS_READ/APPOINTMENTS_WRITE (or APPOINTMENTS_ALL_*) permissions."
          : response.status === 404
            ? "Check SQUARE_LOCATION_ID, team member IDs, and the block customer/service variation IDs for this Square account."
            : emptyField
              ? "Square rejected a segment without naming the field: usually a stale service_variation_version, a variation not bookable at this location, or a team member not assigned to that service."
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
  location_id?: string;
  customer_id?: string;
  appointment_segments?: Array<{ duration_minutes?: number; team_member_id?: string; service_variation_id?: string; service_variation_version?: number }>;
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

export type FreshaCustomerSource = "fresha_block_customer" | "square_existing_email" | "square_existing_phone" | "square_created" | "fallback_hidden" | "fallback_no_contact" | "fallback_error";

/**
 * Finds a Square customer by exact email, then phone; creates one when Fresha shared contact details.
 * Never throws: any problem falls back to SQUARE_FRESHA_BLOCK_CUSTOMER_ID so the slot still gets blocked.
 */
export async function resolveFreshaSquareCustomer(input: { customer: FreshaCustomer; fallbackCustomerId: string }): Promise<{ customerId: string; source: FreshaCustomerSource }> {
  const { customer, fallbackCustomerId } = input;
  const masked = { name: maskName(customer.name), phone: maskContact(customer.phone), email: maskContact(customer.email) };
  if (!customer.email && !customer.phone) {
    const source = customer.hidden ? "fallback_hidden" : "fallback_no_contact";
    logSquare("customer_fallback", { ...masked, source, customerId: maskId(fallbackCustomerId) });
    return { customerId: fallbackCustomerId, source };
  }
  try {
    type FoundCustomer = { id?: string; given_name?: string; family_name?: string; version?: number };
    const search = async (filter: Record<string, unknown>) => {
      const data = await squareRequest<{ customers?: FoundCustomer[] }>("/customers/search", {
        method: "POST",
        body: JSON.stringify({ limit: 1, query: { filter } }),
      });
      return data.customers?.find((entry) => entry.id) ?? null;
    };
    const [givenName, ...rest] = (customer.name ?? "").split(" ").filter(Boolean);
    const familyName = rest.join(" ");
    // Keeps the Square profile on the client's current Fresha name; the shared block customer is never renamed.
    const syncName = async (found: FoundCustomer) => {
      const current = `${found.given_name ?? ""} ${found.family_name ?? ""}`.replace(/\s+/g, " ").trim();
      const wanted = `${givenName ?? ""} ${familyName}`.trim();
      const blocked = (value: string) => /fresha\s*blocked/i.test(value);
      if (!givenName || found.id === fallbackCustomerId || blocked(wanted) || blocked(current) || current.toLowerCase() === wanted.toLowerCase()) return;
      try {
        await squareRequest(`/customers/${encodeURIComponent(found.id!)}`, {
          method: "PUT",
          body: JSON.stringify({ given_name: givenName, family_name: familyName, ...(Number.isInteger(found.version) ? { version: found.version } : {}) }),
        });
        logSquare("customer_name_updated", { ...masked, customerId: maskId(found.id!) });
      } catch (error) {
        logSquare("customer_name_update_failed", { ...masked, customerId: maskId(found.id!), error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
      }
    };
    if (customer.email) {
      const found = await search({ email_address: { exact: customer.email } });
      if (found?.id) {
        logSquare("customer_found", { ...masked, by: "email", customerId: maskId(found.id) });
        await syncName(found);
        return { customerId: found.id, source: "square_existing_email" };
      }
    }
    if (customer.phone) {
      const found = await search({ phone_number: { exact: customer.phone } });
      if (found?.id) {
        logSquare("customer_found", { ...masked, by: "phone", customerId: maskId(found.id) });
        await syncName(found);
        return { customerId: found.id, source: "square_existing_phone" };
      }
    }
    const created = await squareRequest<{ customer?: { id?: string } }>("/customers", {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: idempotencyKey("customer", customer.email ?? "", customer.phone ?? ""),
        ...(givenName ? { given_name: givenName } : {}),
        ...(rest.length ? { family_name: rest.join(" ") } : {}),
        ...(customer.email ? { email_address: customer.email } : {}),
        ...(customer.phone ? { phone_number: customer.phone } : {}),
        reference_id: "fresha",
        note: "Created by Fresha email sync",
      }),
    });
    if (!created.customer?.id) throw new FreshaSquareError("Square did not return a customer id.");
    logSquare("customer_created", { ...masked, customerId: maskId(created.customer.id) });
    return { customerId: created.customer.id, source: "square_created" };
  } catch (error) {
    logSquare("customer_fallback", { ...masked, source: "fallback_error", customerId: maskId(fallbackCustomerId), error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    return { customerId: fallbackCustomerId, source: "fallback_error" };
  }
}

type CatalogVariation = { id: string; version: number | null; itemName: string; variationName: string; teamMemberIds: string[] | null; priceCents: number | null };
const CATALOG_TTL_MS = 10 * 60_000;
let catalogCache: { fetchedAt: number; variations: CatalogVariation[] } | null = null;

async function bookableVariations(fresh = false): Promise<CatalogVariation[] | null> {
  if (!fresh && catalogCache && Date.now() - catalogCache.fetchedAt < CATALOG_TTL_MS) return catalogCache.variations;
  try {
    const variations: CatalogVariation[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const data = await squareRequest<{
        items?: { item_data?: { name?: string; variations?: { id?: string; version?: number; is_deleted?: boolean; item_variation_data?: { name?: string; available_for_booking?: boolean; team_member_ids?: string[]; price_money?: { amount?: number } } }[] } }[];
        cursor?: string;
      }>("/catalog/search-catalog-items", {
        method: "POST",
        body: JSON.stringify({
          product_types: ["APPOINTMENTS_SERVICE"],
          limit: 100,
          ...(process.env.SQUARE_LOCATION_ID?.trim() ? { enabled_location_ids: [process.env.SQUARE_LOCATION_ID.trim()] } : {}),
          ...(cursor ? { cursor } : {}),
        }),
      });
      for (const item of data.items ?? []) {
        for (const variation of item.item_data?.variations ?? []) {
          const details = variation.item_variation_data;
          if (!variation.id || variation.is_deleted || details?.available_for_booking === false) continue;
          variations.push({
            id: variation.id,
            version: Number.isInteger(variation.version) ? variation.version! : null,
            itemName: item.item_data?.name ?? "",
            variationName: details?.name ?? "",
            teamMemberIds: details?.team_member_ids ?? null,
            priceCents: Number.isFinite(details?.price_money?.amount) ? details!.price_money!.amount! : null,
          });
        }
      }
      cursor = data.cursor;
      pages += 1;
    } while (cursor && pages < 10);
    catalogCache = { fetchedAt: Date.now(), variations };
    logSquare("catalog_services_fetched", { count: variations.length });
    return variations;
  } catch (error) {
    logSquare("catalog_services_fetch_failed", { error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    return catalogCache?.variations ?? null;
  }
}

const variationVersionCache = new Map<string, { version: number; fetchedAt: number }>();

/** Square requires service_variation_version on every booking segment; resolve it from the catalog when unknown. */
async function resolveServiceVariationVersion(serviceVariationId: string, fresh = false): Promise<{ version: number | null; source: "provided" | "catalog_search" | "catalog_object" | "unresolved" }> {
  const cached = variationVersionCache.get(serviceVariationId);
  if (!fresh && cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return { version: cached.version, source: "catalog_object" };
  const fromSearch = fresh ? null : (await bookableVariations())?.find((variation) => variation.id === serviceVariationId)?.version ?? null;
  if (fromSearch !== null) return { version: fromSearch, source: "catalog_search" };
  try {
    const data = await squareRequest<{ object?: { type?: string; version?: number; is_deleted?: boolean } }>(`/catalog/object/${encodeURIComponent(serviceVariationId)}`);
    const object = data.object;
    if (object?.type === "ITEM_VARIATION" && !object.is_deleted && Number.isInteger(object.version)) {
      variationVersionCache.set(serviceVariationId, { version: object.version!, fetchedAt: Date.now() });
      return { version: object.version!, source: "catalog_object" };
    }
    logSquare("service_variation_version_invalid_object", { serviceVariationId: maskId(serviceVariationId), type: object?.type ?? null, isDeleted: object?.is_deleted ?? null, hasVersion: Number.isInteger(object?.version) });
  } catch (error) {
    logSquare("service_variation_version_lookup_failed", { serviceVariationId: maskId(serviceVariationId), error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
  }
  return { version: null, source: "unresolved" };
}

type BlockVariationSource = "configured_catalog_search" | "configured_catalog_object" | "configured_item_variation" | "catalog_name_match" | "catalog_unlisted_hold" | "unresolved";

/** Finds a $0 "Fresha Hold / Blocked" variation even when it is not available for online booking. */
async function unlistedFreeHoldVariation(teamMemberId: string): Promise<CatalogVariation | null> {
  try {
    const data = await squareRequest<{
      items?: { item_data?: { name?: string; variations?: { id?: string; version?: number; is_deleted?: boolean; item_variation_data?: { name?: string; team_member_ids?: string[]; price_money?: { amount?: number } } }[] } }[];
    }>("/catalog/search-catalog-items", {
      method: "POST",
      body: JSON.stringify({ text_filter: "Fresha", product_types: ["APPOINTMENTS_SERVICE"], limit: 50 }),
    });
    for (const item of data.items ?? []) {
      for (const variation of item.item_data?.variations ?? []) {
        const details = variation.item_variation_data;
        const name = `${item.item_data?.name ?? ""} ${details?.name ?? ""}`;
        const teamMemberIds = details?.team_member_ids ?? null;
        if (!variation.id || variation.is_deleted || !Number.isInteger(variation.version)) continue;
        if (details?.price_money?.amount !== 0 || !/\b(hold|block(ed)?)\b/i.test(name)) continue;
        if (teamMemberIds?.length && !teamMemberIds.includes(teamMemberId)) continue;
        return { id: variation.id, version: variation.version!, itemName: item.item_data?.name ?? "", variationName: details?.name ?? "", teamMemberIds, priceCents: 0 };
      }
    }
  } catch (error) {
    logSquare("unlisted_hold_lookup_failed", { error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
  }
  return null;
}
const BLOCK_NAME_PATTERN = /\b(fresha|block(ed)?|blocage|bloqu\w*|reserv\w*|r[eé]serv\w*|busy|hold|occup\w*|kh[oó]a)\b/i;

/**
 * Resolves the Square variation used to block a Fresha slot. The configured
 * SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID can be deleted or recreated in Square
 * (GET /catalog/object -> 404); in that case a replacement is picked from the catalog.
 */
async function resolveBlockServiceVariation(configuredId: string, teamMemberId: string, fresh = false): Promise<{ id: string | null; version: number | null; source: BlockVariationSource; name: string | null }> {
  const variations = await bookableVariations(fresh);
  const configured = variations?.find((variation) => variation.id === configuredId);
  if (configured?.version) return { id: configured.id, version: configured.version, source: "configured_catalog_search", name: `${configured.itemName} / ${configured.variationName}` };

  let notFoundReason = "not_in_bookable_catalog";
  try {
    const data = await squareRequest<{
      object?: { type?: string; id?: string; version?: number; is_deleted?: boolean; item_data?: { variations?: { id?: string; version?: number; is_deleted?: boolean }[] } };
    }>(`/catalog/object/${encodeURIComponent(configuredId)}`);
    const object = data.object;
    if (object?.type === "ITEM_VARIATION" && !object.is_deleted && Number.isInteger(object.version)) {
      variationVersionCache.set(configuredId, { version: object.version!, fetchedAt: Date.now() });
      return { id: configuredId, version: object.version!, source: "configured_catalog_object", name: null };
    }
    // The env var sometimes holds the parent ITEM id instead of its variation id.
    const firstVariation = object?.type === "ITEM" && !object.is_deleted ? object.item_data?.variations?.find((variation) => variation.id && !variation.is_deleted && Number.isInteger(variation.version)) : undefined;
    if (firstVariation) {
      logSquare("block_service_variation_configured_is_item", { configuredId: maskId(configuredId), serviceVariationId: maskId(firstVariation.id) });
      return { id: firstVariation.id!, version: firstVariation.version!, source: "configured_item_variation", name: null };
    }
    notFoundReason = object?.is_deleted ? "deleted" : `unexpected_type_${object?.type ?? "none"}`;
  } catch (error) {
    notFoundReason = error instanceof FreshaSquareError && error.status === 404 ? "catalog_object_404" : "catalog_object_lookup_failed";
    if (notFoundReason !== "catalog_object_404") {
      logSquare("block_service_variation_lookup_failed", { configuredId: maskId(configuredId), status: error instanceof FreshaSquareError ? error.status ?? null : null, error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    }
  }

  const usable = (variations ?? []).filter((variation) => variation.version && (!variation.teamMemberIds?.length || variation.teamMemberIds.includes(teamMemberId)));
  const preferredName = process.env.SQUARE_FRESHA_BLOCK_SERVICE_NAME?.trim() || "Fresha Hold / Blocked";
  const label = (variation: CatalogVariation) => `${variation.itemName} ${variation.variationName}`;
  const normalizedLabel = (variation: CatalogVariation) => normalizeTechnicianName(label(variation));
  // Only an explicit $0 price counts as free; variable-price services report no price_money.
  const isFree = (variation: CatalogVariation) => variation.priceCents === 0 || /\bfree\b/i.test(label(variation));
  const isFreshaHold = (variation: CatalogVariation) => /\bfresha\b/i.test(label(variation)) && /\b(hold|block(ed)?)\b/i.test(label(variation));
  // A hold must never be a paid service (e.g. "Body Waxing $15.00"): every candidate is a $0 or Fresha hold variation.
  const byConfiguredName = usable.find((variation) => normalizedLabel(variation).includes(normalizeTechnicianName(preferredName)) && (isFree(variation) || isFreshaHold(variation)));
  const byFreshaHold = usable.find((variation) => isFreshaHold(variation) && isFree(variation)) ?? usable.find(isFreshaHold);
  const byKeyword = usable.find((variation) => BLOCK_NAME_PATTERN.test(label(variation)) && isFree(variation));
  const byFree = usable.find(isFree);
  const listed = byConfiguredName ?? byFreshaHold ?? byKeyword ?? byFree;
  // The hold item may be hidden from online booking, so it is missing from the bookable list.
  const unlisted = listed ? null : await unlistedFreeHoldVariation(teamMemberId);
  const replacement = listed ?? unlisted ?? undefined;
  const source: BlockVariationSource = listed ? "catalog_name_match" : unlisted ? "catalog_unlisted_hold" : "unresolved";
  const holdNotAssigned = !byConfiguredName && !byFreshaHold && (variations ?? []).some((variation) => isFreshaHold(variation) || normalizedLabel(variation).includes(normalizeTechnicianName(preferredName)));
  if (holdNotAssigned) {
    logSquare("block_service_hold_not_assigned_to_team_member", {
      teamMemberId: maskId(teamMemberId),
      hint: "Assign this technician to the 'Fresha Hold / Blocked' service in Square so it is used instead of a regular service.",
    });
  }

  logSquare("block_service_variation_not_found", {
    configuredId: maskId(configuredId),
    reason: notFoundReason,
    catalogCount: variations?.length ?? null,
    usableForTechnician: usable.length,
    replacementId: maskId(replacement?.id),
    replacementName: replacement ? `${replacement.itemName}${replacement.variationName ? ` / ${replacement.variationName}` : ""}` : null,
    replacementSource: source,
    hint: "Update SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID to a current bookable variation id (or set SQUARE_FRESHA_BLOCK_SERVICE_NAME).",
  });
  return replacement
    ? { id: replacement.id, version: replacement.version, source, name: `${replacement.itemName} / ${replacement.variationName}` }
    : { id: null, version: null, source: "unresolved", name: null };
}

type BookingPayload = {
  location_id: string;
  customer_id: string;
  start_at: string;
  appointment_segments: { duration_minutes: number; service_variation_id: string; service_variation_version: number | null; team_member_id: string }[];
};

/** Lists every required Square CreateBooking field that is missing or invalid. */
export function invalidBookingFields(booking: BookingPayload) {
  const problems: string[] = [];
  if (!booking.location_id?.trim()) problems.push("booking.location_id");
  if (!booking.customer_id?.trim()) problems.push("booking.customer_id");
  if (!booking.start_at || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(booking.start_at) || !Number.isFinite(Date.parse(booking.start_at))) problems.push("booking.start_at");
  if (!booking.appointment_segments?.length) problems.push("booking.appointment_segments");
  booking.appointment_segments?.forEach((segment, index) => {
    const prefix = `booking.appointment_segments[${index}]`;
    if (!Number.isInteger(segment.duration_minutes) || segment.duration_minutes <= 0 || segment.duration_minutes > 1440) problems.push(`${prefix}.duration_minutes`);
    if (!segment.service_variation_id?.trim()) problems.push(`${prefix}.service_variation_id`);
    if (!Number.isInteger(segment.service_variation_version) || segment.service_variation_version! <= 0) problems.push(`${prefix}.service_variation_version`);
    if (!segment.team_member_id?.trim()) problems.push(`${prefix}.team_member_id`);
  });
  return problems;
}

/**
 * "Nail Enhancement : Acrylic / Builder-Gel / GelX" and "nail enhancement acrylic builder gel gel x"
 * compare equal: accents, case, dashes, slashes, colons and extra spaces are ignored.
 */
export function serviceNameKeys(value: string) {
  const spaced = normalizeTechnicianName(value);
  return { spaced, compact: spaced.replace(/ /g, "") };
}

function sameServiceName(a: string, b: string) {
  if (!a.trim() || !b.trim()) return false;
  const left = serviceNameKeys(a);
  const right = serviceNameKeys(b);
  return left.spaced === right.spaced || left.compact === right.compact;
}

/**
 * Picks among several matches for one name: a variation explicitly assigned to this technician wins
 * over an unrestricted one; a "Regular" variation breaks remaining ties. Otherwise ambiguous → null.
 */
function pickVariationForTechnician(allowed: CatalogVariation[], teamMemberId: string) {
  if (allowed.length <= 1) return allowed[0] ?? null;
  const assigned = allowed.filter((variation) => variation.teamMemberIds?.includes(teamMemberId));
  const pool = assigned.length ? assigned : allowed;
  if (pool.length === 1) return pool[0];
  return pool.find((variation) => /^regular$/i.test(variation.variationName.trim())) ?? null;
}

/** Normalized match of a Fresha service (or service group) name to a bookable Square variation at SQUARE_LOCATION_ID that this technician can perform. */
export async function matchFreshaServiceVariation(serviceName: string | null, teamMemberId: string) {
  if (!serviceName) return null;
  const variations = await bookableVariations();
  if (!variations) return null;
  const byFullName = variations.filter((variation) => sameServiceName(`${variation.itemName} ${variation.variationName}`, serviceName));
  const byItem = variations.filter((variation) => sameServiceName(variation.itemName, serviceName));
  const byVariation = variations.filter((variation) => sameServiceName(variation.variationName, serviceName));
  const candidates = byFullName.length ? byFullName : byItem.length ? byItem : byVariation;
  const allowed = candidates.filter((variation) => !variation.teamMemberIds?.length || variation.teamMemberIds.includes(teamMemberId));
  const match = pickVariationForTechnician(allowed, teamMemberId);
  logSquare(match ? "service_variation_matched" : "service_variation_unmatched", {
    serviceName,
    normalized: serviceNameKeys(serviceName).spaced,
    matchedBy: byFullName.length ? "item_and_variation" : byItem.length ? "item" : byVariation.length ? "variation" : "none",
    candidates: candidates.length,
    allowedForTechnician: allowed.length,
    serviceVariationId: maskId(match?.id),
    matchedName: match ? `${match.itemName}${match.variationName ? ` / ${match.variationName}` : ""}` : null,
  });
  return match;
}

export type FreshaSegmentPlan = { serviceVariationId: string; version: number | null; durationMinutes: number; label: string };

/**
 * Splits the total Fresha minutes into one segment per service. Missing per-service minutes share
 * whatever the known services leave; the last segment absorbs rounding so the total always matches.
 * Returns null when the minutes cannot be laid out sensibly.
 */
export function layoutSegmentMinutes(minutes: (number | null)[], totalMinutes: number) {
  const total = Math.round(totalMinutes);
  if (!minutes.length || !Number.isFinite(total) || total <= 0) return null;
  const known = minutes.reduce<number>((sum, value) => sum + (Number.isFinite(value) && value! > 0 ? Math.round(value!) : 0), 0);
  const missing = minutes.filter((value) => !(Number.isFinite(value) && value! > 0)).length;
  const remaining = total - known;
  if (missing && remaining < missing * 5) return null;
  const share = missing ? Math.floor(remaining / missing) : 0;
  const laidOut = minutes.map((value) => (Number.isFinite(value) && value! > 0 ? Math.round(value!) : share));
  laidOut[laidOut.length - 1] += total - laidOut.reduce((sum, value) => sum + value, 0);
  return laidOut.every((value) => value > 0) ? laidOut : null;
}

/**
 * Maps each Fresha service to its real bookable Square variation: first via the shared-menu link
 * (menuServiceId → SKU/catalog link), then by exact catalog name. Every service must resolve for a
 * variation the technician can perform; otherwise null so the caller falls back to the hold service.
 */
async function planRealServiceSegments(services: FreshaService[], totalMinutes: number, teamMemberId: string): Promise<FreshaSegmentPlan[] | null> {
  if (!services.length) return null;
  let links: Map<string, SquareServiceVariation> | null = null;
  try {
    links = await getServiceVariationLinks();
  } catch (error) {
    logSquare("real_service_links_failed", { error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
  }
  const catalog = await bookableVariations();
  const bookableFor = (variationId: string) => {
    if (!catalog) return true;
    const variation = catalog.find((candidate) => candidate.id === variationId);
    return Boolean(variation) && (!variation!.teamMemberIds?.length || variation!.teamMemberIds.includes(teamMemberId));
  };

  const resolved: { serviceVariationId: string; version: number | null; minutes: number | null; label: string }[] = [];
  for (const service of services) {
    const linked = service.menuServiceId ? links?.get(service.menuServiceId) : undefined;
    if (linked && bookableFor(linked.variationId)) {
      resolved.push({
        serviceVariationId: linked.variationId,
        version: linked.version,
        minutes: service.durationMinutes ?? linked.durationMinutes,
        label: `${linked.serviceName}${linked.variationName ? ` / ${linked.variationName}` : ""}`,
      });
      continue;
    }
    const byName =
      (service.category ? await matchFreshaServiceVariation(`${service.category} ${service.name}`, teamMemberId) : null) ??
      (await matchFreshaServiceVariation(service.name, teamMemberId));
    if (byName) {
      resolved.push({ serviceVariationId: byName.id, version: byName.version, minutes: service.durationMinutes, label: `${byName.itemName}${byName.variationName ? ` / ${byName.variationName}` : ""}` });
      continue;
    }
    logSquare("real_service_unresolved", { serviceName: service.name, menuServiceId: service.menuServiceId ?? null, linkedButNotBookable: Boolean(linked) });
    return null;
  }

  const minutes = layoutSegmentMinutes(resolved.map((segment) => segment.minutes), totalMinutes);
  if (!minutes) {
    logSquare("real_service_minutes_unlaid", { totalMinutes, perService: resolved.map((segment) => segment.minutes) });
    return null;
  }
  return resolved.map((segment, index) => ({ serviceVariationId: segment.serviceVariationId, version: segment.version, durationMinutes: minutes[index], label: segment.label }));
}

export async function createFreshaSquareBooking(input: {
  eventKey: string;
  eventType: "BOOKING_CREATED" | "BOOKING_RESCHEDULED";
  technician: string;
  startAt: string;
  durationMinutes: number;
  bookingReference: string | null;
  customer?: FreshaCustomer;
  services?: FreshaService[];
  notes?: string | null;
  guestLabel?: string | null;
}) {
  const locationId = process.env.SQUARE_LOCATION_ID?.trim();
  const blockCustomerId = process.env.SQUARE_FRESHA_BLOCK_CUSTOMER_ID?.trim();
  const blockServiceVariationId = process.env.SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID?.trim();
  if (!locationId) throw new FreshaSquareError("SQUARE_LOCATION_ID is not configured.");
  if (!blockCustomerId) throw new FreshaSquareError("SQUARE_FRESHA_BLOCK_CUSTOMER_ID is not configured.");
  if (!blockServiceVariationId) throw new FreshaSquareError("SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID is not configured.");
  logSquare("create_block_started", {
    eventKey: input.eventKey.slice(0, 48),
    eventType: input.eventType,
    technician: input.technician,
    startAt: input.startAt,
    durationMinutes: input.durationMinutes,
    environment: process.env.SQUARE_ENVIRONMENT?.trim(),
    locationId: maskId(locationId),
    blockCustomerId: maskId(blockCustomerId),
    blockServiceVariationId: maskId(blockServiceVariationId),
    services: input.services?.map((service) => service.name) ?? [],
    customer: { name: maskName(input.customer?.name ?? null), hidden: input.customer?.hidden ?? null },
  });

  const teamMemberId = await squareTeamMemberId(input.technician);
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

  const customer = input.customer ?? { name: null, phone: null, email: null, hidden: false };
  const services = input.services ?? [];
  // Real Square customer (exact email/phone search, else create); the shared block customer only
  // when Fresha gave no contact details or Square failed.
  const resolvedCustomer: { customerId: string; source: FreshaCustomerSource } =
    customer.phone || customer.email
      ? await resolveFreshaSquareCustomer({ customer, fallbackCustomerId: blockCustomerId })
      : { customerId: blockCustomerId, source: "fresha_block_customer" };
  const pricedServices = services.filter((service) => Number.isFinite(service.priceCents));
  const sellerNote = buildFreshaSellerNote({
    eventType: input.eventType,
    bookingReference: input.bookingReference,
    eventKey: input.eventKey,
    serviceNames: services.map((service) => service.name),
    customerName: customer.name,
    customerPhone: customer.phone,
    priceCents: pricedServices.length ? pricedServices.reduce((sum, service) => sum + service.priceCents!, 0) : null,
    currency: pricedServices[0]?.currency ?? null,
    durationMinutes: input.durationMinutes,
    guestLabel: input.guestLabel,
  });

  const startAtUtc = new Date(startMs).toISOString();
  const resolveBlock = async (fresh: boolean) => {
    const block = await resolveBlockServiceVariation(blockServiceVariationId, teamMemberId, fresh);
    if (!block.id) {
      throw new FreshaSquareError(
        "SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID was not found in the Square Catalog and no bookable replacement variation is available for this technician.",
        404,
        "NOT_FOUND",
      );
    }
    return block;
  };
  const createBooking = async (customerId: string, plan: FreshaSegmentPlan[], attempt: "enriched" | "fallback", variationSource?: string) => {
    const segments = await Promise.all(plan.map(async (segment) => {
      const resolved = Number.isInteger(segment.version) && segment.version! > 0
        ? { version: segment.version, source: (variationSource ?? "provided") as string }
        : await resolveServiceVariationVersion(segment.serviceVariationId, attempt === "fallback");
      return { segment, resolved };
    }));
    const serviceVariationId = plan.map((segment) => segment.serviceVariationId).join(",");
    const resolved = { version: segments[0]?.resolved.version ?? null, source: segments.map((entry) => entry.resolved.source).join(",") };
    const booking: BookingPayload = {
      location_id: locationId,
      customer_id: customerId,
      start_at: startAtUtc,
      appointment_segments: segments.map(({ segment, resolved: version }) => ({
        duration_minutes: segment.durationMinutes,
        service_variation_id: segment.serviceVariationId,
        service_variation_version: version.version,
        team_member_id: teamMemberId,
      })),
    };
    const invalid = invalidBookingFields(booking);
    const diagnostics = {
      eventKey: input.eventKey.slice(0, 48),
      attempt,
      technician: input.technician,
      startAt: startAtUtc,
      startAtSource: input.startAt,
      durationMinutes: booking.appointment_segments[0].duration_minutes,
      locationId: maskId(locationId),
      customerId: maskId(customerId),
      serviceVariationId: maskId(serviceVariationId),
      serviceVariationVersion: resolved.version,
      serviceVariationVersionSource: resolved.source,
      teamMemberId: maskId(teamMemberId),
      invalidFields: invalid,
    };
    if (invalid.length) {
      logSquare("create_booking_payload_invalid", diagnostics);
      throw new FreshaSquareError(`Square booking payload is missing or has invalid fields: ${invalid.join(", ")}.`, 400, "MISSING_REQUIRED_PARAMETER");
    }
    logSquare("create_booking_payload_ready", diagnostics);
    try {
      return await squareRequest<{ booking?: { id?: string } }>("/bookings", {
        method: "POST",
        body: JSON.stringify({
          idempotency_key: idempotencyKey(input.eventKey, customerId, serviceVariationId, String(resolved.version)),
          booking: { ...booking, seller_note: sellerNote },
        }),
      });
    } catch (error) {
      if (error instanceof FreshaSquareError) logSquare("create_booking_square_rejected", { ...diagnostics, squareStatus: error.status ?? null, squareCode: error.code ?? null, error: error.message.slice(0, 300) });
      throw error;
    }
  };

  let customerId = resolvedCustomer.customerId;
  let customerSource: FreshaCustomerSource = resolvedCustomer.source;
  let serviceVariationId = blockServiceVariationId;
  let result: { booking?: { id?: string } };
  // A parent group ("Nail Enhancement : ...") is booked as a real service only when the Square catalog has
  // a matching item this technician can perform; otherwise the hold keeps the exact .ics minutes.
  const groupOnly = services.some((service) => service.groupOnly);
  const realPlan = await planRealServiceSegments(services, input.durationMinutes, teamMemberId);
  if (groupOnly) {
    logSquare(realPlan ? "real_service_group_matched" : "real_service_group_only_hold", {
      eventKey: input.eventKey.slice(0, 48),
      groups: services.map((service) => service.name),
      durationMinutes: input.durationMinutes,
    });
  }
  let serviceMatched = Boolean(realPlan);
  const holdPlan = (block: { id: string | null; version: number | null }): FreshaSegmentPlan[] => [
    { serviceVariationId: block.id!, version: block.version, durationMinutes: Math.round(input.durationMinutes), label: "Fresha Hold" },
  ];
  try {
    if (realPlan) {
      serviceVariationId = realPlan.map((segment) => segment.serviceVariationId).join(",");
      logSquare("real_service_plan", { eventKey: input.eventKey.slice(0, 48), segments: realPlan.map((segment) => ({ label: segment.label, minutes: segment.durationMinutes, id: maskId(segment.serviceVariationId) })) });
      result = await createBooking(customerId, realPlan, "enriched", "real_service");
    } else {
      // Only when a service is missing from the Square catalog (or not bookable for this column) do we
      // fall back to the hold variation, so the slot is still blocked.
      const block = await resolveBlock(false);
      serviceVariationId = block.id!;
      result = await createBooking(customerId, holdPlan(block), "enriched", `block_${block.source}`);
    }
  } catch (error) {
    const usedEnrichment = customerId !== blockCustomerId || Boolean(realPlan);
    const retryable = error instanceof FreshaSquareError && (error.status === 400 || error.status === 404 || error.status === 409 || error.status === 422);
    // Without enrichment, a 400 can still come from a cached service_variation_version; retry once with a fresh catalog version.
    const staleVersionSuspected = error instanceof FreshaSquareError && error.status === 400;
    if (!retryable || (!usedEnrichment && !staleVersionSuspected)) throw error;
    // The real customer/service was rejected; still block the slot with the configured fallbacks.
    logSquare("create_booking_enriched_rejected_retrying_with_fallback", {
      eventKey: input.eventKey.slice(0, 48),
      status: (error as FreshaSquareError).status ?? null,
      code: (error as FreshaSquareError).code ?? null,
      error: (error as Error).message.slice(0, 300),
      customerId: maskId(customerId),
      serviceVariationId: maskId(serviceVariationId),
    });
    customerId = blockCustomerId;
    customerSource = "fallback_error";
    const block = await resolveBlock(true);
    serviceVariationId = block.id!;
    serviceMatched = false;
    result = await createBooking(customerId, holdPlan(block), "fallback", `block_${block.source}`);
  }
  logSquare("create_block_succeeded", {
    eventKey: input.eventKey.slice(0, 48),
    squareBookingId: result.booking?.id ?? null,
    technician: input.technician,
    startAt: input.startAt,
    durationMinutes: input.durationMinutes,
    customerId: maskId(customerId),
    customerSource,
    serviceVariationId: maskId(serviceVariationId),
    serviceMatched,
  });
  if (!result.booking?.id) logSquare("create_block_missing_id", { eventKey: input.eventKey.slice(0, 48) });
  return {
    created: true as const,
    bookingId: result.booking?.id ?? null,
    occupied: false,
    squareCustomerId: customerId,
    squareCustomerSource: customerSource,
    sellerNote,
  };
}

export type FreshaRescheduleResult =
  | { updated: true; bookingId: string; sellerNote: string | null }
  | { updated: false; reason: "not_tracked" | "missing" | "not_owned" | "occupied" | "rejected"; bookingId: string | null };

/**
 * Moves the existing Fresha Blocked Time to the new start/end (and technician) with UpdateBooking,
 * keeping its seller note so the "[FRESHA] client | Tel | Services | Note" line is preserved.
 * Any non-updated result lets the caller fall back to cancel + recreate.
 */
export async function rescheduleFreshaSquareBooking(input: {
  eventKey: string;
  squareBookingId: string | null;
  bookingReference: string | null;
  technician: string;
  startAt: string;
  durationMinutes: number;
}): Promise<FreshaRescheduleResult> {
  const log = (outcome: string, extra: Record<string, unknown> = {}) => logSquare("reschedule_block_result", {
    eventKey: input.eventKey.slice(0, 48),
    squareBookingId: input.squareBookingId,
    technician: input.technician,
    startAt: input.startAt,
    durationMinutes: input.durationMinutes,
    outcome,
    ...extra,
  });
  if (!input.squareBookingId) {
    log("not_tracked");
    return { updated: false, reason: "not_tracked", bookingId: null };
  }

  let existing: SquareBooking | null = null;
  try {
    existing = await getSquareBooking(input.squareBookingId);
  } catch (error) {
    if (!(error instanceof FreshaSquareError) || error.status !== 404) throw error;
  }
  if (!existing?.id || (existing.status && INACTIVE.has(existing.status))) {
    log("missing", { status: existing?.status ?? null });
    return { updated: false, reason: "missing", bookingId: existing?.id ?? null };
  }
  if (!isFreshaSyncMarker(existing.seller_note, input.bookingReference)) {
    log("not_owned");
    return { updated: false, reason: "not_owned", bookingId: existing.id };
  }

  // Keep whichever technician the manager already dragged the hold onto; only time and length move.
  const existingTeamMemberId = existing.appointment_segments?.[0]?.team_member_id ?? null;
  // A Jenny booking moving between morning and afternoon follows the Jenny / Option 2 column split;
  // otherwise keep whichever technician the manager already dragged the hold onto.
  const shiftTeamMemberIds = new Set(JENNY_SHIFT_COLUMNS.map((name) => SQUARE_TEAM_MEMBER_IDS[name]));
  const followShift = isJennyShiftColumn(input.technician) && (!existingTeamMemberId || shiftTeamMemberIds.has(existingTeamMemberId));
  const teamMemberId = followShift
    ? await squareTeamMemberId(input.technician)
    : existingTeamMemberId || await squareTeamMemberId(input.technician);
  const { bookings, startMs, endMs } = await findBookings({ teamMemberId, startAt: input.startAt, durationMinutes: input.durationMinutes });
  for (const booking of bookings) {
    if (!booking.id || booking.id === existing.id || (booking.status && INACTIVE.has(booking.status))) continue;
    let segmentStart = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
    if (!Number.isFinite(segmentStart)) continue;
    for (const segment of booking.appointment_segments ?? []) {
      const segmentEnd = segmentStart + (segment.duration_minutes ?? 0) * 60_000;
      if (segment.team_member_id === teamMemberId && segmentEnd > startMs && segmentStart < endMs) {
        log("occupied", { conflictingBookingId: booking.id });
        return { updated: false, reason: "occupied", bookingId: existing.id };
      }
      segmentStart = segmentEnd;
    }
  }

  const existingSegments = existing.appointment_segments ?? [];
  if (!existingSegments.length || existingSegments.some((segment) => !segment.service_variation_id) || !Number.isInteger(existing.version)) {
    log("rejected", { error: "Existing block has no service variation or version." });
    return { updated: false, reason: "rejected", bookingId: existing.id };
  }
  // Multi-service bookings keep each real service segment; the new total length is re-laid across them.
  const minutes = layoutSegmentMinutes(existingSegments.map((segment) => segment.duration_minutes ?? null), input.durationMinutes)
    ?? (existingSegments.length === 1 ? [Math.round(input.durationMinutes)] : null);
  if (!minutes) {
    log("rejected", { error: "New duration cannot be split across the existing service segments." });
    return { updated: false, reason: "rejected", bookingId: existing.id };
  }
  const updatedSegments = await Promise.all(existingSegments.map(async (segment, index) => ({
    duration_minutes: minutes[index],
    service_variation_id: segment.service_variation_id!,
    service_variation_version: Number.isInteger(segment.service_variation_version) && segment.service_variation_version! > 0
      ? segment.service_variation_version!
      : (await resolveServiceVariationVersion(segment.service_variation_id!, true)).version,
    team_member_id: followShift ? teamMemberId : segment.team_member_id || teamMemberId,
  })));
  const startAtUtc = new Date(startMs).toISOString();
  try {
    const response = await squareRequest<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(existing.id)}`, {
      method: "PUT",
      body: JSON.stringify({
        idempotency_key: idempotencyKey(input.eventKey, existing.id, "reschedule", String(existing.version)),
        booking: {
          version: existing.version,
          start_at: startAtUtc,
          appointment_segments: updatedSegments,
          ...(existing.seller_note ? { seller_note: existing.seller_note } : {}),
        },
      }),
    });
    log("updated");
    return { updated: true, bookingId: response.booking?.id ?? existing.id, sellerNote: existing.seller_note ?? null };
  } catch (error) {
    if (!(error instanceof FreshaSquareError) || ![400, 404, 409, 422].includes(error.status ?? 0)) throw error;
    log("rejected", { squareStatus: error.status ?? null, squareCode: error.code ?? null, error: error.message.slice(0, 300) });
    return { updated: false, reason: "rejected", bookingId: existing.id };
  }
}

type CancelMatchReason = "tracked_square_booking" | "booking_reference" | "old_time_window";

function markedReference(note: string | undefined) {
  if (!note) return null;
  return note.match(/\bref=([A-Z0-9_-]{1,40})\b/i)?.[1] ?? note.match(/\[Fresha Sync\][^\n]{0,100}Ref:\s*([A-Z0-9-]{5,40})\b/i)?.[1] ?? null;
}

async function cancelSquareBlock(eventKey: string, booking: SquareBooking, bookingReference: string | null) {
  const cancel = (version: number) => squareRequest<{ booking?: SquareBooking }>(`/bookings/${encodeURIComponent(booking.id)}/cancel`, {
    method: "POST",
    body: JSON.stringify({ idempotency_key: idempotencyKey(eventKey, booking.id, String(version)), booking_version: version }),
  });
  if (!Number.isInteger(booking.version) || booking.version! < 1) {
    throw new FreshaSquareError("Square did not return a valid booking version for cancellation.");
  }
  try {
    await cancel(booking.version!);
    return "cancelled" as const;
  } catch (error) {
    if (!(error instanceof FreshaSquareError)) throw error;
    if (error.status === 404) return "missing" as const;
    if (error.status !== 409 && error.code !== "VERSION_MISMATCH") throw error;
    const latest = await getSquareBooking(booking.id);
    if (!latest) return "missing" as const;
    if (!isFreshaSyncMarker(latest.seller_note, bookingReference)) return "not_owned" as const;
    if (latest.status && INACTIVE.has(latest.status)) return "missing" as const;
    if (!Number.isInteger(latest.version) || latest.version! < 1) {
      throw new FreshaSquareError("Square did not return a valid booking version after refresh.");
    }
    await cancel(latest.version!);
    return "cancelled" as const;
  }
}

/**
 * Releases every Fresha-managed Square block for a cancelled/rescheduled Fresha appointment.
 * A block matches by the tracked Square ID, by its Fresha reference, or by overlapping the old
 * time window for the same technician. Blocks marked with a different Fresha reference, and
 * bookings that are neither [Fresha Sync] nor the Fresha Hold service, are never touched.
 */
export async function cancelFreshaSquareBooking(input: {
  eventKey: string;
  bookingReference: string | null;
  squareBookingId: string | null;
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
}) {
  const reference = input.bookingReference?.trim().toLowerCase() || null;
  const holdVariationId = process.env.SQUARE_FRESHA_BLOCK_SERVICE_VARIATION_ID?.trim() || null;
  const candidates = new Map<string, { booking: SquareBooking; reasons: Set<CancelMatchReason> }>();
  const add = (booking: SquareBooking, reason: CancelMatchReason) => {
    const entry = candidates.get(booking.id) ?? { booking, reasons: new Set<CancelMatchReason>() };
    entry.reasons.add(reason);
    candidates.set(booking.id, entry);
  };
  let trackedNotOwned: string | null = null;

  if (input.squareBookingId) {
    let tracked: SquareBooking | null = null;
    try {
      tracked = await getSquareBooking(input.squareBookingId);
    } catch (error) {
      if (!(error instanceof FreshaSquareError) || error.status !== 404) throw error;
    }
    if (tracked?.id) {
      if (isFreshaSyncMarker(tracked.seller_note, input.bookingReference)) add(tracked, "tracked_square_booking");
      else trackedNotOwned = tracked.id;
    }
  }

  if (input.technician && input.startAt) {
    const teamMemberId = await squareTeamMemberId(input.technician);
    const durationMinutes = input.durationMinutes && input.durationMinutes > 0 ? input.durationMinutes : 15;
    const { bookings, startMs, endMs } = await findBookings({ teamMemberId, startAt: input.startAt, durationMinutes });
    for (const candidate of bookings) {
      if (!candidate.id || (candidate.status && INACTIVE.has(candidate.status))) continue;
      const segments = candidate.appointment_segments ?? [];
      const ownSegments = segments.filter((segment) => segment.team_member_id === teamMemberId);
      if (!ownSegments.length) continue;
      const hasMarker = isFreshaSyncMarker(candidate.seller_note);
      const isHoldService = Boolean(holdVariationId) && ownSegments.some((segment) => segment.service_variation_id === holdVariationId);
      if (!hasMarker && !isHoldService) continue;
      const marked = markedReference(candidate.seller_note)?.toLowerCase() ?? null;
      if (reference && marked === reference) {
        add(candidate, "booking_reference");
        continue;
      }
      // A block tagged for another Fresha appointment must stay, even when it overlaps.
      if (reference && marked && marked !== reference) continue;
      let segmentStart = candidate.start_at ? Date.parse(candidate.start_at) : Number.NaN;
      for (const segment of segments) {
        const segmentEnd = segmentStart + (segment.duration_minutes ?? 0) * 60_000;
        const overlaps = segmentStart < endMs - 60_000 && segmentEnd > startMs + 60_000;
        const sameStart = Math.abs(segmentStart - startMs) <= 60_000;
        if (segment.team_member_id === teamMemberId && (sameStart || overlaps)) {
          add(candidate, "old_time_window");
          break;
        }
        segmentStart = segmentEnd;
      }
    }
  }

  const cancelledIds: string[] = [];
  const missingIds: string[] = [];
  const notOwnedIds: string[] = trackedNotOwned ? [trackedNotOwned] : [];
  for (const { booking, reasons } of candidates.values()) {
    const outcome = booking.status && INACTIVE.has(booking.status) ? "missing" : await cancelSquareBlock(input.eventKey, booking, input.bookingReference);
    if (outcome === "cancelled") cancelledIds.push(booking.id);
    else if (outcome === "missing") missingIds.push(booking.id);
    else notOwnedIds.push(booking.id);
    logSquare("fresha_cancel_block_result", {
      eventKey: input.eventKey.slice(0, 48),
      squareBookingId: booking.id,
      matchedBy: [...reasons],
      outcome,
    });
  }

  logSquare("fresha_cancel_summary", {
    eventKey: input.eventKey.slice(0, 48),
    technician: input.technician,
    oldStartAt: input.startAt,
    oldDurationMinutes: input.durationMinutes,
    candidates: candidates.size,
    cancelled: cancelledIds.length,
    alreadyAbsent: missingIds.length,
    notOwned: notOwnedIds.length,
  });

  const bookingIds = [...cancelledIds, ...missingIds];
  const bookingId = bookingIds[0] ?? input.squareBookingId ?? null;
  if (cancelledIds.length) {
    return { cancelled: true as const, alreadyMissing: false as const, bookingId, bookingIds, cancelledCount: cancelledIds.length };
  }
  if (!candidates.size && trackedNotOwned) {
    return { cancelled: false as const, alreadyMissing: false as const, notOwned: true as const, bookingId: trackedNotOwned, bookingIds, cancelledCount: 0 };
  }
  return { cancelled: false as const, alreadyMissing: true as const, bookingId, bookingIds, cancelledCount: 0 };
}
