import { createHmac, timingSafeEqual } from "node:crypto";
import { SQUARE_NAIL_TIME_ZONE } from "@/lib/square-nail-map";
import {
  findSquareCustomerByPhone,
  normalizeNorthAmericanPhone,
  requireSquareLocation,
  RetellApiError,
  squareRequest,
} from "@/lib/retell-nail";

export type SmsLanguage = "en" | "fr" | "bilingual";

function getSigningSecret(): string {
  const secret =
    process.env.RETELL_WEBHOOK_SECRET?.trim() ||
    process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!secret) {
    throw new RetellApiError("Server signing secret is not configured.", 503);
  }
  return secret;
}

export function resolveSmsLanguage(raw?: string | null): SmsLanguage {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "fr" || clean.startsWith("fr")) return "fr";
  if (clean === "en" || clean.startsWith("en")) return "en";
  return "bilingual";
}

export function createManageBookingToken(params: {
  bookingId: string;
  language?: string | null;
  ttlDays?: number;
}): string {
  const secret = getSigningSecret();
  const lang = resolveSmsLanguage(params.language) === "fr" ? "fr" : "en";
  const expSec = Math.floor(Date.now() / 1000) + (params.ttlDays ?? 30) * 86400;
  const payload = Buffer.from(
    JSON.stringify({ b: params.bookingId, l: lang, e: expSec }),
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", secret)
    .update(payload)
    .digest("base64url")
    .slice(0, 22);
  return `${payload}.${sig}`;
}

export function verifyManageBookingToken(token: string): {
  bookingId: string;
  language: "en" | "fr";
} {
  const secret = getSigningSecret();
  const [payload, suppliedSig, extra] = token.trim().split(".");
  if (!payload || !suppliedSig || extra !== undefined) {
    throw new RetellApiError("Invalid appointment link.", 401);
  }

  const expectedSig = createHmac("sha256", secret)
    .update(payload)
    .digest("base64url")
    .slice(0, 22);

  const a = Buffer.from(expectedSig);
  const b = Buffer.from(suppliedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new RetellApiError("Invalid or tampered appointment link.", 401);
  }

  let parsed: { b?: unknown; l?: unknown; e?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      b?: unknown;
      l?: unknown;
      e?: unknown;
    };
  } catch {
    throw new RetellApiError("Malformed appointment token.", 401);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    typeof parsed.b !== "string" ||
    !parsed.b.trim() ||
    typeof parsed.e !== "number" ||
    parsed.e < nowSec
  ) {
    throw new RetellApiError("This appointment link has expired.", 401);
  }

  return {
    bookingId: parsed.b.trim(),
    language: parsed.l === "fr" ? "fr" : "en",
  };
}

export function getPublicBookingBaseUrl(): string {
  return (
    process.env.NEXT_PUBLIC_BOOKING_URL?.trim().replace(/\/+$/, "") ||
    "https://book.tuinailspa.ca"
  );
}

export function buildBookingManageUrl(
  bookingId: string,
  language?: string | null,
): string {
  const token = createManageBookingToken({ bookingId, language });
  return `${getPublicBookingBaseUrl()}/manage?t=${encodeURIComponent(token)}`;
}

export function formatMontrealDateTime(iso: string, lang: "en" | "fr"): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;

  if (lang === "fr") {
    return new Intl.DateTimeFormat("fr-CA", {
      timeZone: SQUARE_NAIL_TIME_ZONE,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date);
  }

  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SQUARE_NAIL_TIME_ZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);
}

async function resolveBookingFromPhone(phoneE164: string): Promise<{
  bookingId: string | null;
  startAtIso: string | null;
}> {
  try {
    const customer = await findSquareCustomerByPhone(phoneE164);
    if (!customer) return { bookingId: null, startAtIso: null };
    const locationId = requireSquareLocation();
    const query = new URLSearchParams({
      location_id: locationId,
      customer_id: customer.id,
      start_at_min: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
      limit: "10",
    });
    const res = await squareRequest<{
      bookings?: { id: string; status?: string; start_at?: string }[];
    }>(`/bookings?${query.toString()}`, { method: "GET" });

    const active = (res.bookings ?? [])
      .filter(
        (b) =>
          (b.status === "ACCEPTED" || b.status === "PENDING") &&
          typeof b.start_at === "string",
      )
      .sort((a, b) => Date.parse(a.start_at!) - Date.parse(b.start_at!));

    return {
      bookingId: active[0]?.id ?? null,
      startAtIso: active[0]?.start_at ?? null,
    };
  } catch {
    return { bookingId: null, startAtIso: null };
  }
}

export function buildBookingConfirmationSms(params: {
  customerName?: string | null;
  service?: string | null;
  startAtIso?: string | null;
  date?: string | null;
  time?: string | null;
  bookingId?: string | null;
  language?: string | null;
}): string {
  const lang = resolveSmsLanguage(params.language);
  const fallbackWhen = [params.date, params.time].filter(Boolean).join(" ");
  const whenEn = params.startAtIso
    ? formatMontrealDateTime(params.startAtIso, "en")
    : fallbackWhen;
  const whenFr = params.startAtIso
    ? formatMontrealDateTime(params.startAtIso, "fr")
    : fallbackWhen;

  const manageUrl = params.bookingId
    ? buildBookingManageUrl(params.bookingId, params.language)
    : getPublicBookingBaseUrl();

  if (lang === "fr") {
    return [
      `Tui Nail & Spa${params.customerName ? ` — Bonjour ${params.customerName}` : ""}`,
      `Rendez-vous : ${params.service ?? "Soin"}${whenFr ? ` (${whenFr})` : ""}`,
      "1570 Rue Saint-Timothée, Montréal",
      "",
      "Touchez pour gérer (1 Confirmer | 2 Modifier | 3 Annuler) :",
      manageUrl,
      "",
      "Ou répondez par SMS : 1 Confirmer, 2 Modifier, 3 Annuler",
    ].join("\n");
  }

  if (lang === "en") {
    return [
      `Tui Nail & Spa${params.customerName ? ` — Hi ${params.customerName}` : ""}`,
      `Booked: ${params.service ?? "Appointment"}${whenEn ? ` (${whenEn})` : ""}`,
      "1570 Rue Saint-Timothée, Montréal",
      "",
      "Tap buttons (1 Confirm | 2 Modify | 3 Cancel):",
      manageUrl,
      "",
      "Or reply by SMS: 1 Confirm, 2 Modify, 3 Cancel",
    ].join("\n");
  }

  return [
    `Tui Nail & Spa — ${params.service ?? "Rendez-vous / Appointment"}`,
    whenFr ? `${whenFr} / ${whenEn}` : null,
    "1570 Rue Saint-Timothée, Montréal",
    "",
    "Boutons / Buttons (1 Confirmer | 2 Modifier | 3 Annuler) :",
    manageUrl,
    "",
    "SMS : 1=Confirm | 2=Modify | 3=Cancel",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function sendBookingConfirmationSms(params: {
  phone: string;
  customerName?: string | null;
  service?: string | null;
  startAtIso?: string | null;
  date?: string | null;
  time?: string | null;
  bookingId?: string | null;
  language?: string | null;
}) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const fromNumber = process.env.TWILIO_PHONE_NUMBER?.trim();

  if (!accountSid || !authToken || !fromNumber) {
    throw new RetellApiError("Twilio SMS environment variables are not configured.", 503);
  }

  const to = normalizeNorthAmericanPhone(params.phone);
  let bookingId = params.bookingId?.trim() || null;
  let startAtIso = params.startAtIso?.trim() || null;

  if (!bookingId) {
    const resolved = await resolveBookingFromPhone(to);
    bookingId = resolved.bookingId;
    startAtIso = startAtIso ?? resolved.startAtIso;
  }

  const bodyText = buildBookingConfirmationSms({
    ...params,
    bookingId,
    startAtIso,
  });

  const form = new URLSearchParams({
    To: to,
    From: fromNumber,
    Body: bodyText,
  });

  const authHeader = Buffer.from(`${accountSid}:${authToken}`).toString("base64");
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${authHeader}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
    },
  );

  const data = (await res.json().catch(() => ({}))) as {
    sid?: string;
    message?: string;
  };
  if (!res.ok) {
    throw new RetellApiError(
      data.message || `Twilio SMS failed with HTTP ${res.status}`,
      502,
    );
  }

  return { sent: true, sid: data.sid ?? null, to, bookingId };
}
