import { timingSafeEqual } from "node:crypto";
import { buildE164 } from "@/data/phone";
import { getServiceVariationLinks } from "@/data/squareVariations";
import {
  SQUARE_NAIL_LOCATION_ID,
  SQUARE_NAIL_TIME_ZONE,
  SQUARE_SERVICE_VARIATIONS,
  SQUARE_TEAM_IDS,
  type NailServiceCategory,
  type NailServiceVariation,
} from "@/lib/square-nail-map";

const SQUARE_PRODUCTION_URL = "https://connect.squareup.com/v2";
const SQUARE_SANDBOX_URL = "https://connect.squareupsandbox.com/v2";
const SQUARE_API_VERSION = "2025-01-23";
const MAX_TEXT_LENGTH = 500;

export class RetellApiError extends Error {
  constructor(message: string, readonly status = 500) {
    super(message);
    this.name = "RetellApiError";
  }
}

export function jsonError(message: string, status: number) {
  return Response.json({ ok: false, error: message }, { status });
}

function matchesRetellSecret(request: Request, secret: string): boolean {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
    ?? request.headers.get("x-retell-webhook-secret")
    ?? "";
  const expectedBytes = Buffer.from(secret);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

export function authorizeRetell(request: Request): boolean {
  const secret = process.env.RETELL_WEBHOOK_SECRET;
  return secret ? matchesRetellSecret(request, secret) : true;
}

export function authorizeRetellConfigured(request: Request): boolean {
  const secret = process.env.RETELL_WEBHOOK_SECRET?.trim();
  return Boolean(secret && matchesRetellSecret(request, secret));
}

export function readCallId(value: unknown, required = true): string | null {
  const callId = readText(value, "call_id", 128, required);
  if (callId && !/^[A-Za-z0-9_-]{8,128}$/.test(callId)) {
    throw new RetellApiError("call_id must be a valid Retell call identifier.", 400);
  }
  return callId;
}

export function readText(value: unknown, label: string, maxLength = MAX_TEXT_LENGTH, required = true): string | null {
  if (typeof value !== "string") {
    if (!required && (value === undefined || value === null)) return null;
    throw new RetellApiError(`${label} must be a string.`, 400);
  }
  const result = value.trim();
  if (!result && !required) return null;
  if (!result || result.length > maxLength) throw new RetellApiError(`${label} must contain 1 to ${maxLength} characters.`, 400);
  return result;
}

export function readLanguage(value: unknown): "vi" | "en" | "fr" {
  if (value === undefined) return "en";
  if (value === "vi" || value === "en" || value === "fr") return value;
  throw new RetellApiError("language must be vi, en, or fr.", 400);
}

export function normalizeNorthAmericanPhone(value: unknown): string {
  if (typeof value !== "string") throw new RetellApiError("customer_phone must be a phone number.", 400);
  const phone = buildE164("1", value);
  if (!phone) throw new RetellApiError("customer_phone must be a valid North American phone number.", 400);
  return phone;
}

export function readCategory(value: unknown): NailServiceCategory {
  if (value === "repair" || value === "hands" || value === "feet" || value === "wax") return value;
  throw new RetellApiError("service_category must be repair, hands, feet, or wax.", 400);
}

function normalizeName(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function findService(category: NailServiceCategory, name: string): NailServiceVariation {
  const needle = normalizeName(name);
  const found = SQUARE_SERVICE_VARIATIONS[category].find((service) =>
    service.serviceId === name || normalizeName(service.nameEn) === needle || normalizeName(service.nameFr) === needle,
  );
  if (!found) throw new RetellApiError(`No Square service mapping was found for "${name}" in ${category}.`, 400);
  return found;
}

export async function getLiveService(service: NailServiceVariation) {
  const live = await getServiceVariationLinks();
  const current = live.get(service.serviceId);
  if (!current || current.variationId !== service.variationId) {
    throw new RetellApiError("The selected service is not currently available in the Square booking catalog.", 409);
  }
  return {
    variationId: current.variationId,
    version: current.version,
    durationMinutes: current.durationMinutes ?? service.durationMinutes,
  };
}

export function getLocationId() {
  const configured = process.env.SQUARE_LOCATION_ID?.trim();
  if (configured && configured !== SQUARE_NAIL_LOCATION_ID) {
    throw new RetellApiError("SQUARE_LOCATION_ID does not match the configured Tui Nail & Spa location.", 503);
  }
  return configured || SQUARE_NAIL_LOCATION_ID;
}

function squareBaseUrl() {
  return process.env.SQUARE_ENVIRONMENT === "sandbox" ? SQUARE_SANDBOX_URL : SQUARE_PRODUCTION_URL;
}

export async function squareRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = process.env.SQUARE_ACCESS_TOKEN?.trim();
  if (!token) throw new RetellApiError("Square is not configured: SQUARE_ACCESS_TOKEN is missing.", 503);
  const response = await fetch(`${squareBaseUrl()}${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      "Square-Version": SQUARE_API_VERSION,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  const data = await response.json().catch(() => ({})) as { errors?: { detail?: string; code?: string }[] } & T;
  if (!response.ok) {
    const detail = data.errors?.map((error) => error.detail || error.code).filter(Boolean).join("; ");
    const status = response.status === 409 ? 409 : response.status === 429 ? 503 : 502;
    throw new RetellApiError(detail || `Square request failed with HTTP ${response.status}.`, status);
  }
  return data;
}

export function requireSquareLocation() {
  const locationId = getLocationId();
  if (!locationId) throw new RetellApiError("Square is not configured: SQUARE_LOCATION_ID is missing.", 503);
  return locationId;
}

export function getEligibleTeamMembers(category: NailServiceCategory, service: NailServiceVariation) {
  const all = Object.entries(SQUARE_TEAM_IDS).map(([name, id]) => ({ name, id }));
  if (category === "repair") return all.filter((member) => member.name !== "Jenny");
  if (category !== "wax") return all;
  return all.filter((member) => {
    if (member.name === "Melina") return false;
    if (member.name === "Nana") return service.waxArea === "body" || service.waxArea === "facial";
    return true;
  });
}

export function parsePreferredTime(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new RetellApiError("preferred_time must be a time string.", 400);
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (!match) throw new RetellApiError("preferred_time must use HH:mm or h:mm AM/PM format.", 400);
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const meridiem = match[3]?.toUpperCase();
  if (minutes > 59 || hours > (meridiem ? 12 : 23) || (meridiem && hours < 1)) throw new RetellApiError("preferred_time is not a valid time.", 400);
  if (meridiem) hours = (hours % 12) + (meridiem === "PM" ? 12 : 0);
  return hours * 60 + minutes;
}

export function isValidDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function localDateParts(date: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SQUARE_NAIL_TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

export function torontoDateTimeToIso(date: string, minutes: number) {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const target = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), hour, minute);
  let guess = target;
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const parts = localDateParts(new Date(guess));
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
    guess += target - represented;
  }
  return new Date(guess).toISOString();
}

export function torontoMinutesOf(value: Date) {
  const parts = localDateParts(value);
  return Number(parts.hour) * 60 + Number(parts.minute);
}

export function isRepairTimeAllowed(startAt: Date, durationMinutes: number) {
  const start = torontoMinutesOf(startAt);
  return start >= 12 * 60 && start < 18 * 60 && start + durationMinutes <= 18 * 60;
}

export function parseStartAt(value: unknown): Date {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw new RetellApiError("start_at must be an ISO 8601 timestamp with a timezone.", 400);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new RetellApiError("start_at is not a valid timestamp.", 400);
  return date;
}

export async function parseJson(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RetellApiError("Request body must be a JSON object.", 400);
  return body as Record<string, unknown>;
}

export function errorResponse(error: unknown) {
  if (error instanceof RetellApiError) return jsonError(error.message, error.status);
  console.error("[v0] Retell nail route failed:", error instanceof Error ? error.message : "Unknown error");
  return jsonError("Unexpected server error while processing the nail appointment request.", 500);
}

export function matchTeamById(teamMemberId: string) {
  return Object.entries(SQUARE_TEAM_IDS).find(([, id]) => id === teamMemberId)?.[0] ?? null;
}
