import { createHash } from "node:crypto";
import { findVerifiedRetellCallContact } from "@/data/retellCallContacts";
import {
  errorResponse,
  findSquareCustomerByPhone,
  normalizeNorthAmericanPhone,
  parseRetellJson,
  readCallId,
  readCustomerName,
  readText,
  requireSquareLocation,
  retellAuthError,
  RetellApiError,
  squareRequest,
} from "@/lib/retell-nail";

type SquareBooking = {
  id: string;
  version?: number;
  status?: string;
  start_at?: string;
  customer_id?: string;
  location_id?: string;
};

type SquareCustomer = {
  id: string;
  given_name?: string;
  family_name?: string;
  phone_number?: string;
};

async function findCustomerByPhoneOrName(phone: string | null, name: string | null): Promise<SquareCustomer | null> {
  if (phone) {
    const byPhone = await findSquareCustomerByPhone(phone);
    if (byPhone) return byPhone;
  }

  const cleanedName = name?.trim();
  if (!cleanedName) return null;

  const [given, ...family] = cleanedName.split(/\s+/);
  const result = await squareRequest<{ customers?: SquareCustomer[] }>("/customers/search", {
    method: "POST",
    body: JSON.stringify({
      query: {
        filter: {
          given_name: { fuzzy: given },
          ...(family.length ? { family_name: { fuzzy: family.join(" ") } } : {}),
        },
      },
      limit: 20,
    }),
  });

  const target = cleanedName.toLowerCase();
  const exact = (result.customers ?? []).filter(
    (c) => `${c.given_name ?? ""} ${c.family_name ?? ""}`.trim().toLowerCase() === target,
  );

  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new RetellApiError(
      "Multiple customers match that name. Please provide the phone number to locate the right booking.",
      409,
    );
  }
  return null;
}

async function resolveTargetBooking(params: {
  bookingId: string | null;
  customerId: string | null;
  locationId: string;
}): Promise<SquareBooking> {
  if (params.bookingId) {
    const res = await squareRequest<{ booking?: SquareBooking }>(
      `/bookings/${encodeURIComponent(params.bookingId)}`,
      { method: "GET" },
    );
    if (!res.booking?.id) {
      throw new RetellApiError("Booking was not found on Square.", 404);
    }
    return res.booking;
  }

  if (!params.customerId) {
    throw new RetellApiError("Provide booking_id, customer_phone, or customer_name to cancel a booking.", 400);
  }

  const url = new URL("https://connect.squareup.com/v2/bookings");
  url.searchParams.set("location_id", params.locationId);
  url.searchParams.set("customer_id", params.customerId);
  url.searchParams.set("start_at_min", new Date(Date.now() - 15 * 60 * 1000).toISOString());
  url.searchParams.set("limit", "20");

  const res = await squareRequest<{ bookings?: SquareBooking[] }>(url.pathname + url.search, {
    method: "GET",
  });

  const now = Date.now();
  const upcoming = (res.bookings ?? [])
    .filter(
      (b) =>
        ["ACCEPTED", "PENDING"].includes(b.status ?? "") &&
        b.start_at &&
        Date.parse(b.start_at) >= now - 15 * 60 * 1000,
    )
    .sort((a, b) => Date.parse(a.start_at!) - Date.parse(b.start_at!));

  if (upcoming.length === 0) {
    throw new RetellApiError("No upcoming active booking was found to cancel.", 404);
  }

  return upcoming[0];
}

export async function handleCancelNailBooking(body: Record<string, unknown>) {
  const callId = readCallId(body.call_id, false);
  const verifiedContact = callId ? await findVerifiedRetellCallContact(callId) : null;

  const bookingId = readText(body.booking_id, "booking_id", 128, false);
  const name = verifiedContact?.customerName ?? readCustomerName(body.customer_name, false);
  const rawPhone =
    verifiedContact?.customerPhone ?? readText(body.customer_phone, "customer_phone", 50, false);
  const phone = rawPhone ? normalizeNorthAmericanPhone(rawPhone) : null;

  const locationId = requireSquareLocation();
  let customerId: string | null = null;

  if (!bookingId && (phone || name)) {
    const customer = await findCustomerByPhoneOrName(phone, name);
    customerId = customer?.id ?? null;
  }

  const booking = await resolveTargetBooking({ bookingId, customerId, locationId });

  if (booking.status === "CANCELLED_BY_CUSTOMER" || booking.status === "CANCELLED_BY_SELLER") {
    return Response.json({
      ok: true,
      cancelled: true,
      alreadyCancelled: true,
      booking_id: booking.id,
      status: booking.status,
      start_at: booking.start_at ?? null,
    });
  }

  if (typeof booking.version !== "number") {
    throw new RetellApiError("Could not read current Square booking version for cancellation.", 502);
  }

  const idempotencyKey = createHash("sha256")
    .update(`cancel-booking:${booking.id}:${booking.version}`)
    .digest("hex");

  const cancelRes = await squareRequest<{ booking?: SquareBooking }>(
    `/bookings/${encodeURIComponent(booking.id)}/cancel`,
    {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: idempotencyKey,
        booking_version: booking.version,
      }),
    },
  );

  return Response.json({
    ok: true,
    cancelled: true,
    booking_id: cancelRes.booking?.id ?? booking.id,
    status: cancelRes.booking?.status ?? "CANCELLED_BY_CUSTOMER",
    start_at: cancelRes.booking?.start_at ?? booking.start_at ?? null,
  });
}

export async function POST(request: Request) {
  const authError = await retellAuthError(request);
  if (authError) return authError;

  try {
    const body = await parseRetellJson(request);
    return await handleCancelNailBooking(body);
  } catch (error) {
    return errorResponse(error);
  }
}
