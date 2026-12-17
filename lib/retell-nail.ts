import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { buildE164 } from "@/data/phone";
import { getServiceVariationLinks } from "@/data/squareVariations";
import { serviceById, type ServiceAddOn } from "@/data/serviceTree";
import { squareAddonVariationLinkKey, surchargeLinkKey } from "@/data/squareServiceMap";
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
  const supplied = (
    request.headers.get("x-retell-webhook-secret")
    ?? request.headers.get("x-retell-secret")
    ?? ""
  ).trim();
  const expectedBytes = Buffer.from(secret);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

export async function retellAuthError(request: Request): Promise<Response | null> {
  const webhookSecret = process.env.RETELL_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    return Response.json(
      { ok: false, error: "Retell webhook authentication is not configured on the server.", code: "RETELL_AUTH_CONFIG_MISSING" },
      { status: 503 },
    );
  }

  if (matchesRetellSecret(request, webhookSecret)) return null;

  return Response.json(
    { ok: false, error: "Missing or invalid Retell webhook secret.", code: "UNAUTHORIZED_WEBHOOK" },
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
  if (typeof value !== "string" && typeof value !== "number") {
    throw new RetellApiError("customer_phone must be a phone number.", 400);
  }

  const raw = String(value).trim();
  if (!raw) {
    throw new RetellApiError("customer_phone must be a valid North American phone number.", 400);
  }

  const digits = raw.replace(/\D+/g, "");
  const tenDigits =
    digits.length === 11 && digits.startsWith("1")
      ? digits.slice(1)
      : digits.length === 10
        ? digits
        : null;

  const built = buildE164("1", tenDigits ?? raw);
  const normalizedPhone = built
    ? built.startsWith("+")
      ? built
      : `+${built.replace(/\D+/g, "")}`
    : tenDigits
      ? `+1${tenDigits}`
      : null;

  if (!normalizedPhone || !/^\+1[2-9]\d{9}$/.test(normalizedPhone)) {
    throw new RetellApiError("customer_phone must be a valid North American phone number.", 400);
  }

  return normalizedPhone;
}

export function readCategory(value: unknown): NailServiceCategory {
  if (value === "repair" || value === "hands" || value === "feet" || value === "removal" || value === "wax") return value;
  throw new RetellApiError("service_category must be repair, hands, feet, removal, or wax.", 400);
}

function normalizeName(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const PLACEHOLDER_CUSTOMER_NAMES = new Set([
  "anonymous", "caller", "customer", "don t know", "dont know", "guest", "i don t know", "i dont know", "n a", "na", "name", "no name", "none", "not provided", "not sure", "null", "phone customer", "square customer", "test", "unknown", "unclear", "unclear audio", "unintelligible", "placeholder",
]);

export function isClearCustomerName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const name = value.trim();
  const normalized = normalizeName(name);
  return name.length >= 2 && name.length <= 120 && /\p{L}/u.test(name)
    && !PLACEHOLDER_CUSTOMER_NAMES.has(normalized)
    && !/^(?:unknown|unclear|placeholder|caller|guest|customer|test)(?:\s|$)/.test(normalized)
    && !/[{}<>]/.test(name);
}

export function readCustomerName(value: unknown, required = true): string | null {
  const name = readText(value, "customer_name", 120, required);
  if (name && !isClearCustomerName(name)) {
    throw new RetellApiError("customer_name must be a clear name, not a placeholder or uncertain transcription.", 400);
  }
  return name;
}

const REMOVAL_ALIASES: Record<string, string[]> = {
  "removal-shellac": ["shellac remover", "shellac removal", "gel polish remover", "gel polish removal", "remover shellac"],
  "removal-enhancement": ["enhancement remover", "enhancement removal", "acrylic removal", "gel x removal", "remover enhancement"],
};

const SHORT_SERVICE_ALIASES: Record<string, Record<string, string[]>> = {
  hands: {
    "manicure": ["manicure no polish", "manicure", "classic manicure", "hands"],
    "shellac": ["shellac", "gel polish", "gel"],
    "regular": ["regular polish", "regular"],
    "refill": ["refill", "fill"],
    "new set": ["new set", "full set", "extensions"],
  },
  feet: {
    "pedicure": ["pedicure no polish", "pedicure", "classic pedicure", "feet"],
    "touch up": ["touch up", "polish change"],
  },
};

const SHORT_SERVICE_ALIASES: Record<string, Record<string, string[]>> = {
  hands: {
    "manicure": ["manicure no polish", "manicure", "classic manicure", "hands"],
    "shellac": ["shellac", "gel polish", "gel"],
    "regular": ["regular polish", "regular"],
    "refill": ["refill", "fill"],
    "new set": ["new set", "full set", "extensions"],
  },
  feet: {
    "pedicure": ["pedicure no polish", "pedicure", "classic pedicure", "feet"],
    "touch up": ["touch up", "polish change"],
  },
};

const SHORT_SERVICE_ALIASES: Record<string, Record<string, string[]>> = {
  repair: {
    "repair": ["repair", "nail repair", "broken nail", "chipped nail", "fix nail"],
    "nail repair": ["repair", "nail repair", "broken nail", "fix nail"],
  },
  hands: {
    "manicure": ["manicure no polish", "manicure", "classic manicure", "hands"],
    "shellac": ["shellac", "gel polish", "gel"],
    "regular": ["regular polish", "regular"],
    "refill": ["refill", "fill"],
    "new set": ["new set", "full set", "extensions"],
    "overlay": ["overlay", "builder gel", "gel x", "acrylic"],
  },
  feet: {
    "pedicure": ["pedicure no polish", "pedicure", "classic pedicure", "feet"],
    "touch up": ["touch up", "polish change"],
  },
  wax: {
    "wax": ["wax", "waxing"],
    "bikini": ["bikini"],
    "brazilian": ["brazilian"],
  },
};

const SHORT_SERVICE_ALIASES: Record<string, Record<string, string[]>> = {
  repair: {
    "repair": ["repair", "nail repair", "broken nail", "chipped nail", "fix nail"],
    "nail repair": ["repair", "nail repair", "broken nail", "fix nail"],
  },
  hands: {
    "manicure": ["manicure no polish", "manicure", "classic manicure", "hands"],
    "shellac": ["shellac", "gel polish", "gel"],
    "regular": ["regular polish", "regular"],
    "refill": ["refill", "fill"],
    "new set": ["new set", "full set", "extensions"],
    "overlay": ["overlay", "builder gel", "gel x", "acrylic"],
  },
  feet: {
    "pedicure": ["pedicure no polish", "pedicure", "classic pedicure", "feet"],
    "touch up": ["touch up", "polish change"],
  },
  wax: {
    "wax": ["wax", "waxing"],
    "bikini": ["bikini"],
    "brazilian": ["brazilian"],
  },
};

export function findService(category: NailServiceCategory, name: string): NailServiceVariation {
  const cleaned = name.replace(/^(?:\\"|\\'|["'\\])+|(?:\\"|\\'|["'\\])+$/g, "").trim();
  const needle = normalizeName(cleaned);
  if (category === "removal" && needle === "remover") {
    throw new RetellApiError("Please specify Shellac / Gel Polish removal or nail enhancement removal.", 400);
  }
  const variations = SQUARE_SERVICE_VARIATIONS[category] ?? [];
  let found = variations.find((service) =>
    service.serviceId === cleaned
    || normalizeName(service.nameEn) === needle
    || normalizeName(service.nameFr) === needle
    || (REMOVAL_ALIASES[service.serviceId] ?? []).some((alias) => normalizeName(alias) === needle),
  );
  if (!found && needle) {
    found = variations.find((service) =>
      normalizeName(service.nameEn).includes(needle)
      || normalizeName(service.nameFr).includes(needle)
      || needle.includes(normalizeName(service.nameEn))
      || (category === "repair" && needle.includes("repair")),
    );
  }
  if (!found && SHORT_SERVICE_ALIASES[category]?.[needle]) {
    const candidates = SHORT_SERVICE_ALIASES[category][needle];
    found = variations.find((service) =>
      candidates.some((c) => normalizeName(service.nameEn).includes(c) || normalizeName(service.nameFr).includes(c)),
    );
  }
  if (!found && variations.length === 1 && needle) {
    found = variations[0];
  }
  if (!found) {
    throw new RetellApiError(`No Square service mapping was found for "${cleaned}" in ${category}.`, 400);
  }
  return found;
}

export function parseServiceAddOn(service: NailServiceVariation, value: unknown): ServiceAddOn | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new RetellApiError("add_on_key must be a string.", 400);
  const addOn = serviceById.get(service.serviceId)?.addOn;
  if (!addOn || addOn.key !== value) throw new RetellApiError("The selected add-on is not available for this service.", 400);
  return addOn;
}

export async function getLiveServiceAddOn(service: NailServiceVariation, addOn: ServiceAddOn) {
  const live = await getServiceVariationLinks();
  const variation = live.get(squareAddonVariationLinkKey(addOn.key)) ?? live.get(surchargeLinkKey(service.serviceId, addOn.key));
  if (!variation || variation.priceCents !== Math.round(addOn.priceCad * 100) || variation.durationMinutes !== addOn.durationMinutes) {
    throw new RetellApiError("The selected add-on is not currently available in the Square booking catalog.", 409);
  }
  return { variationId: variation.variationId, version: variation.version, durationMinutes: addOn.durationMinutes };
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

type SquareCustomer = { id: string; phone_number?: string; given_name?: string; family_name?: string; note?: string };

export async function findSquareCustomerByPhone(phone: string): Promise<SquareCustomer | null> {
  const normalizedPhone = normalizeNorthAmericanPhone(phone);
  const tenDigitPhone = normalizedPhone.slice(2);
  const candidates = Array.from(new Set([normalizedPhone, tenDigitPhone]));

  for (const exactPhone of candidates) {
    let result: { customers?: SquareCustomer[] };
    try {
      result = await squareRequest<{ customers?: SquareCustomer[] }>("/customers/search", {
        method: "POST",
        body: JSON.stringify({
          query: {
            filter: {
              phone_number: { exact: exactPhone },
            },
          },
          limit: 20,
        }),
      });
    } catch (error) {
      if (error instanceof RetellApiError && /^resource not found\.?$/i.test(error.message.trim())) {
        continue;
      }
      throw error;
    }

    for (const customer of result.customers ?? []) {
      if (!customer.phone_number) continue;
      try {
        if (normalizeNorthAmericanPhone(customer.phone_number) === normalizedPhone) {
          return customer;
        }
      } catch {
        // Bỏ qua số điện thoại không chuẩn Bắc Mỹ trên hồ sơ Square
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
  const call = asRecord(body.call);
  const callArgs = asRecord(call.args);
  const args = { ...callArgs, ...asRecord(body.args) };
  const sources = [args, body, call];
  const callId = firstNonEmpty([args.call_id, body.call_id, call.call_id]);
  const rawCustomerPhone = firstNonEmpty(sources.flatMap((source) => [
    source.customer_phone,
    source.phone,
    source.phone_number,
    source.user_number,
    source.from_number,
    source.caller_phone,
  ]));
  const rawCallerPhone = firstNonEmpty(sources.flatMap((source) => [
    source.caller_phone,
    source.customer_phone,
    source.phone,
    source.phone_number,
    source.user_number,
    source.from_number,
  ]));
  const customerPhone = rawCustomerPhone === undefined ? undefined : normalizeNorthAmericanPhone(rawCustomerPhone);
  const callerPhone = rawCallerPhone === undefined ? undefined : normalizeNorthAmericanPhone(rawCallerPhone);
  const customerName = firstNonEmpty(sources.flatMap((source) => [source.customer_name, source.caller_name, source.name]));
  const callerName = firstNonEmpty(sources.flatMap((source) => [source.caller_name, source.customer_name, source.name]));
  const language = readLanguage(firstNonEmpty([args.lang, args.language, body.lang, body.language, call.lang, call.language]));

  return {
    ...body,
    ...args,
    call_id: callId,
    customer_phone: customerPhone,
    caller_phone: callerPhone,
    customer_name: customerName,
    caller_name: callerName,
    language,
    lang: language,
  };
}

export async function parseRetellJson(
  request: Request,
  options: { requireCallId?: boolean; requireLanguage?: boolean } = {},
): Promise<Record<string, unknown>> {
  const body = await parseJson(request);
  const args = asRecord(body.args);
  const call = asRecord(body.call);
  const callArgs = asRecord(call.args);
  const mergedArgs = { ...callArgs, ...args };
  const callId = firstNonEmpty([mergedArgs.call_id, body.call_id, call.call_id]);
  readCallId(callId, options.requireCallId ?? false);
  const language = firstNonEmpty([mergedArgs.lang, mergedArgs.language, body.lang, body.language, call.lang, call.language]);
  if (options.requireLanguage) readRequiredLanguage(language);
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
