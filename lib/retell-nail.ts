import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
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

const RETELL_SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

function matchesRetellSecret(request: Request, secret: string): boolean {
  const supplied = (request.headers.get("x-retell-webhook-secret") ?? "").trim();
  const expectedBytes = Buffer.from(secret);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

function matchesRetellSignature(rawBody: string, apiKey: string, signature: string): boolean {
  const match = /^v=(\d+),d=([a-f\d]{64})$/i.exec(signature.trim());
  if (!match) return false;

  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > RETELL_SIGNATURE_TOLERANCE_MS) return false;

  const expectedDigest = createHmac("sha256", apiKey).update(rawBody + match[1], "utf8").digest();
  const suppliedDigest = Buffer.from(match[2], "hex");
  return expectedDigest.length === suppliedDigest.length && timingSafeEqual(expectedDigest, suppliedDigest);
}

export async function retellAuthError(request: Request): Promise<Response | null> {
  const webhookSecret = process.env.RETELL_WEBHOOK_SECRET?.trim();
  const apiKey = process.env.RETELL_API_KEY?.trim();
  const signature = request.headers.get("x-retell-signature");

  if (!webhookSecret && !apiKey) {
    return Response.json(
      { ok: false, error: "Retell webhook authentication is not configured on the server.", code: "RETELL_AUTH_CONFIG_MISSING" },
      { status: 503 },
    );
  }

  if (webhookSecret && matchesRetellSecret(request, webhookSecret)) return null;

  if (signature !== null) {
    if (!apiKey) {
      return Response.json(
        { ok: false, error: "RETELL_API_KEY is required to verify x-retell-signature.", code: "RETELL_API_KEY_MISSING" },
        { status: 503 },
      );
    }

    try {
      const rawBody = await request.clone().text();
      if (matchesRetellSignature(rawBody, apiKey, signature)) return null;
    } catch {
      return Response.json(
        { ok: false, error: "Retell request signature could not be verified.", code: "INVALID_RETELL_SIGNATURE" },
        { status: 401 },
      );
    }
  }

  return Response.json(
    { ok: false, error: "Missing or invalid Retell authentication header.", code: "UNAUTHORIZED_WEBHOOK" },
    { status: 401 },
  );
}

type RetellCallerVerificationClaims = {
  version: 1;
  callId: string;
  callerPhone: string;
  language: "vi" | "en" | "fr";
  expiresAt: number;
};

const MAX_CALLER_VERIFICATION_TTL_MS = 20 * 60 * 1000;

export function createRetellCallerVerificationToken(claims: Omit<RetellCallerVerificationClaims, "version">) {
  const secret = process.env.RETELL_WEBHOOK_SECRET?.trim();
  if (!secret) throw new RetellApiError("Retell webhook authentication is not configured on the server.", 503);
  const now = Date.now();
  if (!Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now || claims.expiresAt > now + MAX_CALLER_VERIFICATION_TTL_MS) {
    throw new RetellApiError("Caller verification token expiry is invalid.", 400);
  }
  const payload = Buffer.from(JSON.stringify({ version: 1, ...claims })).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function assertRetellCallerVerificationToken(
  token: string,
  expected: Pick<RetellCallerVerificationClaims, "callId" | "callerPhone">,
) {
  const secret = process.env.RETELL_WEBHOOK_SECRET?.trim();
  if (!secret) throw new RetellApiError("Retell webhook authentication is not configured on the server.", 503);

  const [payload, suppliedSignature, extra] = token.split(".");
  if (!payload || !suppliedSignature || extra !== undefined) {
    throw new RetellApiError("Caller verification link is invalid or expired.", 401);
  }

  const expectedSignature = createHmac("sha256", secret).update(payload).digest();
  const actualSignature = Buffer.from(suppliedSignature, "base64url");
  if (actualSignature.length !== expectedSignature.length || !timingSafeEqual(actualSignature, expectedSignature)) {
    throw new RetellApiError("Caller verification link is invalid or expired.", 401);
  }

  let claims: Partial<RetellCallerVerificationClaims>;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<RetellCallerVerificationClaims>;
  } catch {
    throw new RetellApiError("Caller verification link is invalid or expired.", 401);
  }

  const now = Date.now();
  if (
    claims.version !== 1
    || typeof claims.callId !== "string"
    || typeof claims.callerPhone !== "string"
    || (claims.language !== "vi" && claims.language !== "en" && claims.language !== "fr")
    || !Number.isSafeInteger(claims.expiresAt)
    || claims.expiresAt! <= now
    || claims.expiresAt! > now + MAX_CALLER_VERIFICATION_TTL_MS
    || claims.callId !== expected.callId
    || claims.callerPhone !== expected.callerPhone
  ) {
    throw new RetellApiError("Caller verification link is invalid or expired.", 401);
  }
}

export async function authorizeRetell(request: Request): Promise<boolean> {
  return (await retellAuthError(request)) === null;
}

export async function authorizeRetellConfigured(request: Request): Promise<boolean> {
  return authorizeRetell(request);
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
  if (typeof value !== "string") return "en";
  const language = value.trim().toLowerCase();
  return language === "vi" || language === "fr" ? language : "en";
}

export function readRequiredLanguage(value: unknown): "vi" | "en" | "fr" {
  if (typeof value !== "string") throw new RetellApiError("language must be VI, EN, or FR.", 400);
  const language = value.trim().toLowerCase();
  if (language !== "vi" && language !== "en" && language !== "fr") {
    throw new RetellApiError("language must be VI, EN, or FR.", 400);
  }
  return language;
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

type SquareCustomer = { id: string; phone_number?: string; given_name?: string; family_name?: string };

export async function findSquareCustomerByPhone(phone: string): Promise<SquareCustomer | null> {
  const normalizedPhone = normalizeNorthAmericanPhone(phone);
  const searchVariants = [normalizedPhone];
  const seen = new Set<string>();

  for (const searchPhone of searchVariants) {
    const result = await squareRequest<{ customers?: SquareCustomer[] }>("/customers/search", {
      method: "POST",
      body: JSON.stringify({ query: { filter: { phone_number: { exact: searchPhone } } }, limit: 20 }),
    });
    for (const customer of result.customers ?? []) {
      if (seen.has(customer.id)) continue;
      seen.add(customer.id);
      if (!customer.phone_number) continue;
      try {
        if (normalizeNorthAmericanPhone(customer.phone_number) === normalizedPhone) return customer;
      } catch {
        // Ignore malformed phone values returned by Square rather than matching them loosely.
      }
    }
  }

  return null;
}

export async function findOrCreateSquareCustomer(name: string, phone: string, note?: string): Promise<SquareCustomer> {
  const normalizedPhone = normalizeNorthAmericanPhone(phone);
  const existing = await findSquareCustomerByPhone(normalizedPhone);
  if (existing) return existing;

  const [givenName, ...familyParts] = name.trim().split(/\s+/);
  const result = await squareRequest<{ customer?: SquareCustomer }>("/customers", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: createHash("sha256").update(`retell-customer:${normalizedPhone}`).digest("hex"),
      given_name: givenName,
      family_name: familyParts.join(" ") || undefined,
      phone_number: normalizedPhone,
      ...(note ? { note: note.slice(0, 500) } : {}),
    }),
  });
  if (!result.customer?.id) throw new RetellApiError("Square did not return a customer profile.", 502);
  return result.customer;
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
    if (member.name === "Melika") return false;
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

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function firstNonEmpty(values: unknown[]) {
  return values.find((value) => value !== undefined && value !== null && (typeof value !== "string" || value.trim().length > 0));
}

export function normalizeRetellPayload(body: Record<string, unknown>): Record<string, unknown> {
  const args = asRecord(body.args);
  const call = asRecord(body.call);
  const callId = args.call_id ?? body.call_id ?? call.call_id;
  const sources = [args, body, call];
  const phone = firstNonEmpty(sources.flatMap((source) => [
    source.customer_phone,
    source.caller_phone,
    source.phone,
    source.user_number,
    source.from_number,
  ]));
  const callerName = firstNonEmpty(sources.flatMap((source) => [source.customer_name, source.caller_name, source.name]));
  const language = firstNonEmpty([args.lang, args.language, body.lang, body.language]);

  return {
    ...body,
    ...args,
    call_id: callId === undefined || callId === null ? `call_${randomUUID().replace(/-/g, "")}` : callId,
    customer_phone: args.customer_phone ?? body.customer_phone ?? phone,
    caller_phone: args.caller_phone ?? body.caller_phone ?? phone,
    customer_name: args.customer_name ?? body.customer_name ?? callerName,
    caller_name: args.caller_name ?? body.caller_name ?? callerName,
    language: language ?? "en",
  };
}

export async function parseRetellJson(
  request: Request,
  options: { requireCallId?: boolean; requireLanguage?: boolean } = {},
): Promise<Record<string, unknown>> {
  const body = await parseJson(request);
  const args = asRecord(body.args);
  const call = asRecord(body.call);
  const callId = args.call_id ?? body.call_id ?? call.call_id;
  if (options.requireCallId && (callId === undefined || callId === null || (typeof callId === "string" && !callId.trim()))) {
    throw new RetellApiError("call_id is required.", 400);
  }
  if (options.requireLanguage) {
    readRequiredLanguage(firstNonEmpty([args.lang, args.language, body.lang, body.language]));
  }
  return normalizeRetellPayload(body);
}

export function errorResponse(error: unknown) {
  if (error instanceof RetellApiError) return jsonError(error.message, error.status);
  console.error("[v0] Retell nail route failed:", error instanceof Error ? error.message : "Unknown error");
  return jsonError("Unexpected server error while processing the nail appointment request.", 500);
}

export function matchTeamById(teamMemberId: string) {
  return Object.entries(SQUARE_TEAM_IDS).find(([, id]) => id === teamMemberId)?.[0] ?? null;
}
