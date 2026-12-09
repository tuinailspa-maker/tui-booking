import { findVerifiedRetellCallContact } from "@/data/retellCallContacts";
import { errorResponse, retellAuthError, findOrCreateSquareCustomer, findSquareCustomerByPhone, normalizeNorthAmericanPhone, parseRetellJson, readCallId, readText, requireSquareLocation, RetellApiError, squareRequest } from "@/lib/retell-nail";

const SIX_MONTHS_MS = 183 * 24 * 60 * 60 * 1000;
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
type SquareCustomer = { id: string; given_name?: string; family_name?: string; phone_number?: string; note?: string };
type SquareBooking = {
  id: string;
  status?: string;
  start_at?: string;
  customer_note?: string;
  appointment_segments?: { service_variation_id?: string; team_member_id?: string; duration_minutes?: number }[];
};
type SquareVariation = { id?: string; item_variation_data?: { name?: string } };

async function searchCustomer(phone: string | null, name: string | null): Promise<SquareCustomer | null> {
  if (phone) return findSquareCustomerByPhone(phone);
  if (!name) return null;

  const [given, ...family] = name.split(/\s+/);
  const result = await squareRequest<{ customers?: SquareCustomer[] }>("/customers/search", {
    method: "POST",
    body: JSON.stringify({ query: { filter: { given_name: { fuzzy: given }, ...(family.length ? { family_name: { fuzzy: family.join(" ") } } : {}) } }, limit: 20 }),
  });
  const exactMatches = (result.customers ?? []).filter((customer) =>
    `${customer.given_name ?? ""} ${customer.family_name ?? ""}`.trim().toLowerCase() === name.toLowerCase(),
  );
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) throw new RetellApiError("Multiple Square customers have that name. Provide the customer phone number to identify the right record.", 409);
  return null;
}

async function listCustomerBookings(customerId: string, locationId: string) {
  const from = new Date(Date.now() - SIX_MONTHS_MS).toISOString();
  const through = new Date(Date.now() + YEAR_MS).toISOString();
  const bookings: SquareBooking[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const url = new URL("https://connect.squareup.com/v2/bookings");
    url.searchParams.set("location_id", locationId);
    url.searchParams.set("customer_id", customerId);
    url.searchParams.set("start_at_min", from);
    url.searchParams.set("start_at_max", through);
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const result = await squareRequest<{ bookings?: SquareBooking[]; cursor?: string }>(url.pathname + url.search, { method: "GET" });
    bookings.push(...(result.bookings ?? []));
    cursor = result.cursor;
    if (!cursor) break;
  }
  return bookings;
}

async function readServiceNames(bookings: SquareBooking[]) {
  const ids = [...new Set(bookings.flatMap((booking) => (booking.appointment_segments ?? []).flatMap((segment) => segment.service_variation_id ? [segment.service_variation_id] : [])))];
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 100) {
    const result = await squareRequest<{ objects?: SquareVariation[] }>("/catalog/batch-retrieve", {
      method: "POST",
      body: JSON.stringify({ object_ids: ids.slice(start, start + 100), include_related_objects: true }),
    });
    for (const variation of result.objects ?? []) if (variation.id && variation.item_variation_data?.name) names.set(variation.id, variation.item_variation_data.name);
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
    const name = verifiedContact?.customerName ?? readText(body.customer_name, "customer_name", 120, false);
    const rawPhone = verifiedContact?.customerPhone ?? readText(body.customer_phone, "customer_phone", 50, false);
    if (!name && !rawPhone) throw new RetellApiError("Provide customer_phone or customer_name.", 400);
    const phone = verifiedContact?.customerPhone ?? (rawPhone ? normalizeNorthAmericanPhone(rawPhone) : null);
    const locationId = requireSquareLocation();
    let customer = await searchCustomer(phone, name);
    let profileCreated = false;
    if (!customer && phone && verifiedContact) {
      customer = await findOrCreateSquareCustomer(
        name ?? "Phone customer",
        phone,
        "Verified caller profile created during Retell customer history lookup.",
      );
      profileCreated = true;
    }
    if (!customer) return Response.json({
      ok: true,
      found: false,
      should_create_profile: Boolean(phone && verifiedContact),
      suggested_popup: !verifiedContact,
      customer: null,
      completed: [],
      upcoming: [],
      message: verifiedContact
        ? "No matching Square customer was found; a phone number is needed to create a profile."
        : "No matching Square customer was found; verify the caller before creating a profile.",
    });

    const bookings = await listCustomerBookings(customer.id, locationId);
    const serviceNames = await readServiceNames(bookings);
    const now = Date.now();
    const toSummary = (booking: SquareBooking) => ({
      booking_id: booking.id,
      status: booking.status ?? "UNKNOWN",
      start_at: booking.start_at ?? null,
      services: (booking.appointment_segments ?? []).map((segment) => ({
        name: segment.service_variation_id ? serviceNames.get(segment.service_variation_id) ?? "Service" : "Service",
        duration_minutes: segment.duration_minutes ?? null,
      })),
      customer_note: booking.customer_note ?? null,
    });
    const completed = bookings.filter((booking) => booking.status === "COMPLETED" && booking.start_at && Date.parse(booking.start_at) < now)
      .sort((a, b) => Date.parse(b.start_at!) - Date.parse(a.start_at!)).slice(0, 5).map(toSummary);
    const upcoming = bookings.filter((booking) => ["ACCEPTED", "PENDING"].includes(booking.status ?? "") && booking.start_at && Date.parse(booking.start_at) >= now)
      .sort((a, b) => Date.parse(a.start_at!) - Date.parse(b.start_at!)).slice(0, 10).map(toSummary);

    return Response.json({
      ok: true,
      found: true,
      profile_created: profileCreated,
      customer: {
        id: customer.id,
        name: [customer.given_name, customer.family_name].filter(Boolean).join(" ") || null,
        phone: customer.phone_number ?? phone,
        note: customer.note ?? null,
      },
      completed,
      upcoming,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
