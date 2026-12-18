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

const HISTORY_LOOKBACK_MS = 24 * 30 * 24 * 60 * 60 * 1000;
const UPCOMING_LOOKAHEAD_MS = 365 * 24 * 60 * 60 * 1000;

type SquareCustomer = {
  id: string;
  given_name?: string;
  family_name?: string;
  phone_number?: string;
  note?: string;
};

type SquareBooking = {
  id: string;
  status?: string;
  start_at?: string;
  customer_note?: string;
  appointment_segments?: {
    service_variation_id?: string;
    team_member_id?: string;
    duration_minutes?: number;
  }[];
};

type SquareVariation = {
  id?: string;
  item_variation_data?: { name?: string };
};

async function searchCustomerByName(name: string): Promise<SquareCustomer | null> {
  const cleanedName = name.trim();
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

  const normalizedTarget = cleanedName.toLowerCase();
  const exactMatches = (result.customers ?? []).filter(
    (customer) =>
      `${customer.given_name ?? ""} ${customer.family_name ?? ""}`.trim().toLowerCase() ===
      normalizedTarget,
  );

  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) {
    throw new RetellApiError(
      "Multiple Square customers have that name. Provide the customer phone number to identify the right record.",
      409,
    );
  }
  return null;
}

async function searchCustomer(
  phone: string | null,
  name: string | null,
): Promise<SquareCustomer | null> {
  if (phone) {
    const byPhone = await findSquareCustomerByPhone(phone);
    if (byPhone) return byPhone;
  }
  if (name) {
    return searchCustomerByName(name);
  }
  return null;
}

async function listCustomerBookings(
  customerId: string,
  locationId: string,
): Promise<SquareBooking[]> {
  const now = Date.now();
  const minTime = now - HISTORY_LOOKBACK_MS;
  const maxTime = now + UPCOMING_LOOKAHEAD_MS;
  const chunkMs = 30 * 24 * 60 * 60 * 1000;
  const byId = new Map<string, SquareBooking>();

  for (let windowStart = minTime; windowStart < maxTime; windowStart += chunkMs) {
    const windowEnd = Math.min(windowStart + chunkMs, maxTime);
    const from = new Date(windowStart).toISOString();
    const through = new Date(windowEnd).toISOString();
    let cursor: string | undefined;

    for (let page = 0; page < 5; page += 1) {
      const params = new URLSearchParams({
        location_id: locationId,
        customer_id: customerId,
        start_at_min: from,
        start_at_max: through,
        limit: "100",
      });
      if (cursor) params.set("cursor", cursor);

      let result: { bookings?: SquareBooking[]; cursor?: string };
      try {
        result = await squareRequest<{ bookings?: SquareBooking[]; cursor?: string }>(
          `/bookings?${params.toString()}`,
          { method: "GET" },
        );
      } catch (error) {
        if (error instanceof RetellApiError && /^resource not found\.?$/i.test(error.message.trim())) {
          break;
        }
        throw error;
      }

      for (const booking of result.bookings ?? []) {
        if (booking.id) byId.set(booking.id, booking);
      }
      cursor = result.cursor;
      if (!cursor) break;
    }
  }

  return [...byId.values()];
}

async function readServiceNames(bookings: SquareBooking[]): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      bookings.flatMap((booking) =>
        (booking.appointment_segments ?? []).flatMap((segment) =>
          segment.service_variation_id ? [segment.service_variation_id] : [],
        ),
      ),
    ),
  ];

  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 100) {
    const result = await squareRequest<{ objects?: SquareVariation[] }>("/catalog/batch-retrieve", {
      method: "POST",
      body: JSON.stringify({
        object_ids: ids.slice(start, start + 100),
        include_related_objects: true,
      }),
    });

    for (const variation of result.objects ?? []) {
      if (variation.id && variation.item_variation_data?.name) {
        names.set(variation.id, variation.item_variation_data.name);
      }
    }
  }

  return names;
}

export async function POST(request: Request) {
  const authError = await retellAuthError(request);
  if (authError) return authError;

  try {
    const body = await parseRetellJson(request);
    const callId = readCallId(body.call_id, false);
    const verifiedContact = callId ? await findVerifiedRetellCallContact(callId) : null;

    const name = verifiedContact?.customerName ?? readCustomerName(body.customer_name, false);
    const rawPhone =
      verifiedContact?.customerPhone ?? readText(body.customer_phone, "customer_phone", 50, false);

    if (!name && !rawPhone) {
      throw new RetellApiError("Provide customer_phone or customer_name.", 400);
    }

    const phone = verifiedContact?.customerPhone
      ? normalizeNorthAmericanPhone(verifiedContact.customerPhone)
      : rawPhone
        ? normalizeNorthAmericanPhone(rawPhone)
        : null;

    const locationId = requireSquareLocation();
    const customer = await searchCustomer(phone, name);

    if (!customer) {
      return Response.json({
        ok: true,
        found: false,
        customer: null,
        history: [],
        completed: [],
        upcoming: [],
        isNewCustomer: true,
      });
    }

    const bookings = await listCustomerBookings(customer.id, locationId);
    const serviceNames = await readServiceNames(bookings);
    const now = Date.now();

    const toSummary = (booking: SquareBooking) => ({
      booking_id: booking.id,
      status: booking.status ?? "UNKNOWN",
      start_at: booking.start_at ?? null,
      services: (booking.appointment_segments ?? []).map((segment) => ({
        name: segment.service_variation_id
          ? (serviceNames.get(segment.service_variation_id) ?? "Service")
          : "Service",
        duration_minutes: segment.duration_minutes ?? null,
      })),
      customer_note: booking.customer_note ?? null,
    });

    const completed = bookings
      .filter(
        (booking) =>
          booking.status === "COMPLETED" &&
          booking.start_at &&
          Date.parse(booking.start_at) < now,
      )
      .sort((a, b) => Date.parse(b.start_at!) - Date.parse(a.start_at!))
      .slice(0, 5)
      .map(toSummary);

    const upcoming = bookings
      .filter(
        (booking) =>
          ["ACCEPTED", "PENDING"].includes(booking.status ?? "") &&
          booking.start_at &&
          Date.parse(booking.start_at) >= now,
      )
      .sort((a, b) => Date.parse(a.start_at!) - Date.parse(b.start_at!))
      .slice(0, 10)
      .map(toSummary);

    const history = [...upcoming, ...completed];

    return Response.json({
      ok: true,
      found: true,
      customer: {
        id: customer.id,
        name: [customer.given_name, customer.family_name].filter(Boolean).join(" ") || name || null,
        phone: customer.phone_number ?? phone,
        note: customer.note ?? null,
      },
      history,
      completed,
      upcoming,
      isNewCustomer: false,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
