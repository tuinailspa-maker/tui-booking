import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray } from "drizzle-orm";
import { calculateBill, taxCents } from "@/data/billing";
import { appointmentBillMerges, REPORT_USER_ID, reportsDb, serviceRevenueReports } from "@/data/reports-db";
import { SQUARE_API_VERSION } from "@/data/squareConfig";
import { SQUARE_ADDON_VARIATION_LINK_PREFIX } from "@/data/squareServiceMap";
import type { SquarePaymentSummary } from "@/data/squarePayment";
import { getStaffRoster } from "@/data/squareStaff";
import { getServiceVariationLinks } from "@/data/squareVariations";
import { allServices, serviceById, serviceDisplayName, serviceDisplayNameWithAddOn, type ServiceAddOnKey } from "@/data/serviceTree";
import { normalizeReportServices, type ReportModifier, type ReportServiceLine } from "@/data/reportServices";
import { BUSINESS_TIME_ZONE } from "@/data/staffSchedule";
import { sourceFromNotes, type BookingSource } from "@/data/bookingSource";

/** `[FRESHA]` in any booking note, the order note / ticket / reference, or a line-item note marks a Fresha checkout. */
function checkoutSource(order: SquareOrder | null | undefined, bookings: Array<SyncBooking | null | undefined> = []): BookingSource {
  return sourceFromNotes(
    ...bookings.flatMap((booking) => [booking?.seller_note, booking?.customer_note]),
    order?.note,
    order?.ticket_name,
    order?.reference_id,
    ...(order?.line_items ?? []).map((item) => item.note),
  );
}

/** Looks up a Square booking's notes to classify a checkout saved from /admin. Unknown or walk-in ids are Direct. */
export async function bookingSourceForCheckout(bookingIds: string[], orderId?: string | null): Promise<BookingSource> {
  const squareIds = bookingIds.filter((id) => id && !id.startsWith(WALK_IN_BOOKING_PREFIX));
  const [bookings, order] = await Promise.all([
    Promise.all(squareIds.map(async (id) => {
      try { return (await squareRequest<{ booking?: SyncBooking }>(`/bookings/${encodeURIComponent(id)}`)).booking ?? null; } catch { return null; }
    })),
    orderId ? squareRequest<{ order?: SquareOrder }>(`/orders/${encodeURIComponent(orderId)}`).then((result) => result.order ?? null).catch(() => null) : Promise.resolve(null),
  ]);
  return checkoutSource(order, bookings);
}

export const ADMIN_LOCATION_ID = "R73A64VPAR34X";
const NO_SERVICE_MARKER = "[TUI_NO_SERVICE]";
const GROUP_MARKER = /Booking request ([^,]+), guest (\d+)\/(\d+)/;
const INACTIVE_STATUSES = new Set(["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SELLER", "DECLINED", "NO_SHOW"]);
/** A Square checkout can close a little before the booked start (early arrival) or hours after it. */
const EARLY_CHECKOUT_WINDOW_MS = 3 * 60 * 60 * 1000;
const LATE_CHECKOUT_WINDOW_MS = 12 * 60 * 60 * 1000;

export type SyncSegment = { duration_minutes?: number; team_member_id?: string; service_variation_id?: string };
export type SyncBooking = { id: string; status?: string; start_at?: string; customer_id?: string; seller_note?: string; customer_note?: string; appointment_segments?: SyncSegment[] };
export type ServiceSelection = { serviceIds: string[]; addOns: Record<string, ServiceAddOnKey> };
export type BookingGroup = { key: string; primaryId: string; bookings: SyncBooking[] };
export type ReconciledCheckout = { bookingId: string; serviceIds: string[][]; addOns: Record<string, ServiceAddOnKey>[]; payment: SquarePaymentSummary };

type VariationRef = { serviceId: string; addOnKey?: ServiceAddOnKey; priceCents?: number };
export type VariationIndex = {
  byVariationId: Map<string, VariationRef>;
  byAddonVariationId: Map<string, ServiceAddOnKey>;
  byModifierId: Map<string, { name: string; priceCents?: number }>;
  linkedServiceIds: Set<string>;
};

type SquareMoney = { amount?: number };
type SquareOrder = {
  id: string;
  location_id?: string;
  reference_id?: string;
  note?: string;
  ticket_name?: string;
  customer_id?: string;
  state?: string;
  closed_at?: string;
  created_at?: string;
  updated_at?: string;
  metadata?: Record<string, string>;
  fulfillments?: { pickup_details?: { recipient?: { display_name?: string } } }[];
  line_items?: {
    catalog_object_id?: string;
    name?: string;
    variation_name?: string;
    quantity?: string;
    note?: string;
    base_price_money?: SquareMoney;
    total_money?: SquareMoney;
    modifiers?: { catalog_object_id?: string; name?: string; quantity?: string; base_price_money?: SquareMoney; total_price_money?: SquareMoney }[];
  }[];
  taxes?: { percentage?: string; applied_money?: SquareMoney }[];
  service_charges?: { name?: string; applied_money?: SquareMoney; total_money?: SquareMoney }[];
  tenders?: { type?: string; customer_id?: string; tip_money?: SquareMoney; card_details?: { entry_method?: string; card?: { card_brand?: string; last_4?: string } } }[];
  total_money?: SquareMoney;
  total_tax_money?: SquareMoney;
  total_tip_money?: SquareMoney;
  total_discount_money?: SquareMoney;
};

function squareBaseUrl() {
  return process.env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com/v2" : "https://connect.squareup.com/v2";
}

async function squareRequest<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${squareBaseUrl()}${path}`, {
    method: body ? "POST" : "GET",
    cache: "no-store",
    headers: { Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`, "Square-Version": SQUARE_API_VERSION, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const details = Array.isArray(data.errors) ? data.errors.map((error: { detail?: string }) => error.detail).filter(Boolean).join("; ") : "";
    throw new Error(details || `Square returned HTTP ${response.status}.`);
  }
  return data as T;
}

export function torontoDate(value: string | Date) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(value));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function torontoMidnightUtc(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  const localParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(targetUtc));
  const values = Object.fromEntries(localParts.map((part) => [part.type, part.value]));
  const representedUtc = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day), Number(values.hour), Number(values.minute), Number(values.second));
  return new Date(targetUtc - (representedUtc - targetUtc));
}

export function nextDate(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
}

/** Reads the "Services: …" list the booking flow writes into the seller note. */
export function parseSellerNoteServices(note: string | undefined): ServiceSelection {
  if (note?.includes(NO_SERVICE_MARKER)) return { serviceIds: [], addOns: {} };
  const match = note?.match(/Services:\s*([\s\S]+?)(?:\. Guest subtotal|\. Combo discount:|$)/);
  const serviceIds: string[] = [];
  const addOns: Record<string, ServiceAddOnKey> = {};
  if (!match) return { serviceIds, addOns };
  for (const rawLine of match[1].split(/;\s*/)) {
    const label = rawLine.split(/\s+—\s+\$/)[0]?.trim();
    if (!label) continue;
    const found = allServices.flatMap((service) => {
      const keys: (ServiceAddOnKey | undefined)[] = service.addOn ? [undefined, service.addOn.key] : [undefined];
      return keys.map((addOnKey) => ({ service, addOnKey, label: serviceDisplayNameWithAddOn(service, "en", addOnKey) }));
    }).find((item) => item.label === label);
    if (found) {
      serviceIds.push(found.service.id);
      if (found.addOnKey) addOns[found.service.id] = found.addOnKey;
    }
  }
  return { serviceIds, addOns };
}

export async function loadVariationIndex(): Promise<VariationIndex> {
  const index: VariationIndex = { byVariationId: new Map(), byAddonVariationId: new Map(), byModifierId: new Map(), linkedServiceIds: new Set() };
  try {
    for (const [key, variation] of await getServiceVariationLinks()) {
      if (key.startsWith(SQUARE_ADDON_VARIATION_LINK_PREFIX)) {
        index.byAddonVariationId.set(variation.variationId, key.slice(SQUARE_ADDON_VARIATION_LINK_PREFIX.length) as ServiceAddOnKey);
        continue;
      }
      const [serviceId, addOnKey] = key.split(":");
      if (!serviceById.has(serviceId) || index.byVariationId.has(variation.variationId)) continue;
      const price = typeof variation.priceCents === "number" ? { priceCents: variation.priceCents } : {};
      index.byVariationId.set(variation.variationId, addOnKey ? { serviceId, addOnKey: addOnKey as ServiceAddOnKey, ...price } : { serviceId, ...price });
      if (!addOnKey) index.linkedServiceIds.add(serviceId);
    }
  } catch (error) {
    console.error("[v0] Square variation lookup failed; using seller notes for services:", error instanceof Error ? error.message : error);
  }
  return index;
}

type CatalogObject = {
  id: string;
  type?: string;
  item_data?: { name?: string };
  item_variation_data?: { item_id?: string; name?: string; price_money?: SquareMoney };
  modifier_data?: { name?: string; price_money?: SquareMoney };
};

const normalizeName = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, " ").replace(/\b(\w{2,}?)s\b/g, "$1").trim();

/** Matches a Square catalog label (item + variation name) to the serviceTree service with the longest name inside it, preferring an exact price. */
function matchServiceByName(labels: string[], priceCents?: number): VariationRef | null {
  const haystacks = labels.map(normalizeName).filter(Boolean).map((label) => ` ${label} `);
  if (haystacks.some((label) => ["extra strong calcium gel", "gel calcium extra fort", "treatment extra strong calcium gel", "traitement gel calcium extra fort"].includes(label.trim()))) {
    return { serviceId: "treatment-extra-calcium-strong-gel" };
  }
  let best: { ref: VariationRef; score: number } | null = null;
  for (const service of allServices) {
    const keys: (ServiceAddOnKey | undefined)[] = service.addOn ? [undefined, service.addOn.key] : [undefined];
    for (const addOnKey of keys) {
      const names = [serviceDisplayNameWithAddOn(service, "en", addOnKey), serviceDisplayNameWithAddOn(service, "fr", addOnKey), ...(addOnKey ? [] : [service.nameEn, service.nameFr])]
        .map(normalizeName).filter((name) => name.length >= 3);
      const length = Math.max(0, ...names.filter((name) => haystacks.some((label) => label.includes(` ${name} `))).map((name) => name.length));
      if (length === 0) continue;
      const price = addOnKey ? service.addOn?.priceCad : service.price;
      const score = length + (typeof priceCents === "number" && typeof price === "number" && Math.round(price * 100) === priceCents ? 1000 : 0);
      if (!best || score > best.score) best = { ref: addOnKey ? { serviceId: service.id, addOnKey } : { serviceId: service.id }, score };
    }
  }
  return best?.ref ?? null;
}

/** Adds unlinked Square variations and modifiers by matching catalog names and prices to the internal service map. */
export async function extendVariationIndex(index: VariationIndex, variationIds: Iterable<string>) {
  const unknown = Array.from(new Set(variationIds)).filter((id) => id && !index.byVariationId.has(id) && !index.byAddonVariationId.has(id) && !index.byModifierId.has(id));
  try {
    for (let start = 0; start < unknown.length; start += 100) {
      const result = await squareRequest<{ objects?: CatalogObject[]; related_objects?: CatalogObject[] }>("/catalog/batch-retrieve", {
        object_ids: unknown.slice(start, start + 100),
        include_related_objects: true,
      });
      const itemNames = new Map((result.related_objects ?? []).filter((object) => object.type === "ITEM").map((object) => [object.id, object.item_data?.name ?? ""]));
      for (const object of result.objects ?? []) {
        if (object.type === "MODIFIER" && object.modifier_data) {
          index.byModifierId.set(object.id, {
            name: object.modifier_data.name ?? "",
            ...(typeof object.modifier_data.price_money?.amount === "number" ? { priceCents: object.modifier_data.price_money.amount } : {}),
          });
          continue;
        }
        const variation = object.item_variation_data;
        if (object.type !== "ITEM_VARIATION" || !variation) continue;
        const ref = matchServiceByName([variation.name ?? "", itemNames.get(variation.item_id ?? "") ?? ""], variation.price_money?.amount);
        if (ref) {
          index.byVariationId.set(object.id, { ...ref, ...(typeof variation.price_money?.amount === "number" ? { priceCents: variation.price_money.amount } : {}) });
          if (!ref.addOnKey) index.linkedServiceIds.add(ref.serviceId);
        }
      }
    }
  } catch (error) {
    console.error("[v0] Square catalog lookup for unlinked variations failed:", error instanceof Error ? error.message : error);
  }
  return index;
}

export const segmentVariationIds = (bookings: SyncBooking[]) =>
  bookings.flatMap((booking) => (booking.appointment_segments ?? []).flatMap((segment) => segment.service_variation_id ? [segment.service_variation_id] : []));

/** Maps Square catalog variation ids back to internal services; null if any id is not an internal service. */
function selectionFromVariationIds(variationIds: string[], index: VariationIndex): ServiceSelection | null {
  if (variationIds.length === 0) return null;
  const serviceIds: string[] = [];
  const addOns: Record<string, ServiceAddOnKey> = {};
  for (const variationId of variationIds) {
    const ref = index.byVariationId.get(variationId);
    if (!ref) continue;
    if (!serviceIds.includes(ref.serviceId)) serviceIds.push(ref.serviceId);
    if (ref.addOnKey) addOns[ref.serviceId] = ref.addOnKey;
  }
  return serviceIds.length > 0 ? { serviceIds, addOns } : null;
}

function sameSelection(left: ServiceSelection, right: ServiceSelection) {
  return left.serviceIds.length === right.serviceIds.length
    && left.serviceIds.every((id) => right.serviceIds.includes(id) && (left.addOns[id] ?? "") === (right.addOns[id] ?? ""));
}

/**
 * Square's current appointment segments are the source of truth for what the guest is getting.
 * Services that have no Square catalog variation can never appear in a segment, so they are kept from the seller note.
 */
export function resolveBookingSelection(booking: SyncBooking, index: VariationIndex): ServiceSelection {
  const note = parseSellerNoteServices(booking.seller_note);
  if (booking.seller_note?.includes(NO_SERVICE_MARKER)) return note;
  const segmentIds = (booking.appointment_segments ?? []).flatMap((segment) => segment.service_variation_id ? [segment.service_variation_id] : []);
  const selectedAddOnKeys = new Set(Object.values(note.addOns));
  const selectedAddOnVariationIds = new Set(Array.from(index.byAddonVariationId)
    .filter(([, addOnKey]) => selectedAddOnKeys.has(addOnKey))
    .map(([variationId]) => variationId));
  const keptCounts = new Map<string, number>();
  const filteredSegmentIds = segmentIds.filter((variationId) => {
    if (!selectedAddOnVariationIds.has(variationId)) return true;
    const ref = index.byVariationId.get(variationId);
    const keepCount = ref && !ref.addOnKey
      ? note.serviceIds.filter((serviceId) => serviceId === ref.serviceId).length
      : 0;
    const kept = keptCounts.get(variationId) ?? 0;
    if (kept >= keepCount) return false;
    keptCounts.set(variationId, kept + 1);
    return true;
  });
  const live = selectionFromVariationIds(filteredSegmentIds, index);
  if (!live) return note;
  if (note.serviceIds.length === 0) return live;

  // Older calcium catalog links can resolve to the standalone treatment service rather than the
  // add-on alias. The seller note identifies that segment as an add-on, not a second charge.
  const calciumServiceId = "treatment-extra-calcium-strong-gel";
  const calciumAddOnService = note.serviceIds.find((serviceId) => {
    const service = serviceById.get(serviceId);
    return serviceId !== calciumServiceId && service?.addOn?.key === "extra-calcium-gel" && note.addOns[serviceId] === "extra-calcium-gel";
  });
  if (calciumAddOnService && live.serviceIds.length > note.serviceIds.length && live.serviceIds.includes(calciumServiceId)) {
    live.serviceIds = live.serviceIds.filter((serviceId) => serviceId !== calciumServiceId);
    live.addOns[calciumAddOnService] = "extra-calcium-gel";
  }

  const noteInSquare: ServiceSelection = { serviceIds: note.serviceIds.filter((id) => index.linkedServiceIds.has(id)), addOns: note.addOns };
  if (sameSelection(noteInSquare, live)) return note;
  const hasUnresolvedSegments = (booking.appointment_segments ?? []).some((segment) =>
    segment.service_variation_id && !index.byVariationId.has(segment.service_variation_id),
  );
  const noteFallbackIds = note.serviceIds.filter((id) =>
    !live.serviceIds.includes(id) && (!index.linkedServiceIds.has(id) || hasUnresolvedSegments),
  );
  return {
    serviceIds: [...live.serviceIds, ...noteFallbackIds],
    addOns: { ...note.addOns, ...live.addOns },
  };
}

export function groupSquareBookings(bookings: SyncBooking[]): BookingGroup[] {
  const groups = new Map<string, { guestIndex: number; booking: SyncBooking }[]>();
  for (const booking of bookings) {
    const marker = booking.seller_note?.match(GROUP_MARKER);
    const key = marker?.[1] ?? booking.id;
    groups.set(key, [...(groups.get(key) ?? []), { guestIndex: Number(marker?.[2] ?? 1), booking }]);
  }
  return Array.from(groups, ([key, entries]) => {
    const sorted = entries.sort((left, right) => left.guestIndex - right.guestIndex).map((entry) => entry.booking);
    return { key, primaryId: sorted[0].id, bookings: sorted };
  });
}

export async function fetchDayBookings(date: string): Promise<SyncBooking[]> {
  const startAt = torontoMidnightUtc(date);
  const endAt = torontoMidnightUtc(nextDate(date));
  const bookings: SyncBooking[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ location_id: ADMIN_LOCATION_ID, start_at_min: startAt.toISOString(), start_at_max: endAt.toISOString(), limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await squareRequest<{ bookings?: SyncBooking[]; cursor?: string }>(`/bookings?${query}`);
    bookings.push(...(page.bookings ?? []));
    cursor = page.cursor;
  } while (cursor);
  return bookings.filter((booking) => {
    const startTime = booking.start_at ? Date.parse(booking.start_at) : Number.NaN;
    return !INACTIVE_STATUSES.has(booking.status ?? "") && Number.isFinite(startTime) && startTime >= startAt.getTime() && startTime < endAt.getTime();
  });
}

/** Square rejects a missing, invalid or empty range ("end_time must be after begin_time"), e.g. a future day capped at now. */
function isSearchableWindow(startAt: Date, endAt: Date, label: string): boolean {
  const start = startAt?.getTime();
  const end = endAt?.getTime();
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) return true;
  console.warn(`[v0] Skipping Square ${label} search: invalid time window`, {
    begin: Number.isFinite(start) ? startAt.toISOString() : String(startAt),
    end: Number.isFinite(end) ? endAt.toISOString() : String(endAt),
  });
  return false;
}

const SEARCH_CLOCK_SKEW_MS = 60_000;

/**
 * Orders and payments share one UTC window. Reversed bounds are swapped; the end is capped at now
 * (Square has nothing paid in the future), so a window that starts after now (e.g. a later Toronto day)
 * collapses to begin = end and returns null without querying Square.
 */
export function normalizeSearchWindow(from: Date, to: Date, now = Date.now()): { startAt: Date; endAt: Date } | null {
  let start = from?.getTime();
  let end = to?.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    console.warn("[v0] Skipping Square checkout search: missing time window", { begin: String(from), end: String(to) });
    return null;
  }
  if (start > end) [start, end] = [end, start];
  end = Math.min(end, now + SEARCH_CLOCK_SKEW_MS);
  if (start >= end) return null;
  return { startAt: new Date(start), endAt: new Date(end) };
}

async function searchCompletedOrders(startAt: Date, endAt: Date): Promise<SquareOrder[]> {
  if (!isSearchableWindow(startAt, endAt, "orders")) return [];
  const orders: SquareOrder[] = [];
  let cursor: string | undefined;
  do {
    const page = await squareRequest<{ orders?: SquareOrder[]; cursor?: string }>("/orders/search", {
      location_ids: [ADMIN_LOCATION_ID],
      query: {
        filter: { state_filter: { states: ["COMPLETED"] }, date_time_filter: { closed_at: { start_at: startAt.toISOString(), end_at: endAt.toISOString() } } },
        sort: { sort_field: "CLOSED_AT", sort_order: "ASC" },
      },
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    orders.push(...(page.orders ?? []));
    cursor = page.cursor;
  } while (cursor);
  return orders;
}

export type SquarePaymentRecord = {
  id: string;
  status?: string;
  source_type?: string;
  order_id?: string;
  customer_id?: string;
  team_member_id?: string;
  created_at?: string;
  tip_money?: SquareMoney;
  card_details?: { entry_method?: string; card?: { card_brand?: string; last_4?: string } };
};

export const WALK_IN_BOOKING_PREFIX = "square-walkin:";
export const walkInBookingId = (orderId: string) => `${WALK_IN_BOOKING_PREFIX}${orderId}`;
const isCardPayment = (payment: SquarePaymentRecord) => payment.source_type === "CARD" || Boolean(payment.card_details);
/** Appointments checkouts often carry no customer, so fall back to the booked price and time. */
const AMOUNT_MATCH_EARLY_MS = 60 * 60 * 1000;
const AMOUNT_MATCH_LATE_MS = 6 * 60 * 60 * 1000;

/** Completed Square payments (v2/payments) in a time window, including Square POS and Appointments checkouts. */
async function listCompletedPayments(startAt: Date, endAt: Date): Promise<SquarePaymentRecord[]> {
  if (!isSearchableWindow(startAt, endAt, "payments")) return [];
  const payments: SquarePaymentRecord[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ location_id: ADMIN_LOCATION_ID, begin_time: startAt.toISOString(), end_time: endAt.toISOString(), sort_order: "ASC", limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await squareRequest<{ payments?: SquarePaymentRecord[]; cursor?: string }>(`/payments?${query}`);
    payments.push(...(page.payments ?? []).filter((payment) => payment.status === "COMPLETED"));
    cursor = page.cursor;
  } while (cursor);
  return payments;
}

/** Orders behind payments that the closed-order search did not return (v2/orders/batch-retrieve). */
async function batchRetrieveOrders(orderIds: string[]): Promise<SquareOrder[]> {
  const orders: SquareOrder[] = [];
  for (let start = 0; start < orderIds.length; start += 100) {
    const page = await squareRequest<{ orders?: SquareOrder[] }>("/orders/batch-retrieve", { location_id: ADMIN_LOCATION_ID, order_ids: orderIds.slice(start, start + 100) });
    orders.push(...(page.orders ?? []).filter((order) => order.state !== "CANCELED"));
  }
  return orders;
}

type SquareCustomer = { id: string; given_name?: string; family_name?: string; phone_number?: string };
type CustomerKeys = { name?: string; phone?: string };

const customerNameKey = (customer: SquareCustomer) => {
  const name = normalizeName(`${customer.given_name ?? ""} ${customer.family_name ?? ""}`);
  return name.length >= 3 ? name : undefined;
};
const customerPhoneKey = (phone?: string) => {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : undefined;
};

/** Square Appointments often creates a second customer profile at checkout, so ids alone miss the same person. */
async function loadCustomerKeys(customerIds: string[]): Promise<Map<string, CustomerKeys>> {
  const keys = new Map<string, CustomerKeys>();
  for (let start = 0; start < customerIds.length; start += 100) {
    try {
      const page = await squareRequest<{ responses?: Record<string, { customer?: SquareCustomer }> }>("/customers/bulk-retrieve", { customer_ids: customerIds.slice(start, start + 100) });
      for (const response of Object.values(page.responses ?? {})) {
        if (response.customer) keys.set(response.customer.id, { name: customerNameKey(response.customer), phone: customerPhoneKey(response.customer.phone_number) });
      }
    } catch (error) {
      console.warn("Square customer lookup failed; matching by customer id only", error);
    }
  }
  return keys;
}

const amountOf = (money?: SquareMoney) => typeof money?.amount === "number" ? money.amount : 0;

function resolveOrderItemRef(item: NonNullable<SquareOrder["line_items"]>[number], index: VariationIndex, order?: SquareOrder): VariationRef | undefined {
  const catalogId = item.catalog_object_id;
  const existing = catalogId ? index.byVariationId.get(catalogId) : undefined;
  if (existing) return existing;
  const labels = [item.variation_name ?? "", item.name ?? ""];
  const itemName = normalizeName(labels.join(" "));
  const itemPriceCents = item.base_price_money?.amount;
  const itemGuest = item.note?.match(/\bGuest\s+(\d+)\b/i)?.[1];

  if (order && itemName) {
    for (const candidate of order.line_items ?? []) {
      const candidateGuest = candidate.note?.match(/\bGuest\s+(\d+)\b/i)?.[1];
      const notesBelongToDifferentGuests = itemGuest && candidateGuest ? itemGuest !== candidateGuest : item.note && candidate.note && candidate.note !== item.note;
      if (candidate === item || notesBelongToDifferentGuests) continue;
      const parentRef = candidate.catalog_object_id ? index.byVariationId.get(candidate.catalog_object_id) : undefined;
      const resolvedParent = parentRef ?? matchServiceByName([candidate.variation_name ?? "", candidate.name ?? ""], candidate.base_price_money?.amount);
      if (!resolvedParent || resolvedParent.addOnKey) continue;
      const parent = serviceById.get(resolvedParent.serviceId);
      const addOn = parent?.addOn;
      if (!addOn || !itemName.includes(normalizeName(addOn.nameEn))) continue;
      if (typeof itemPriceCents === "number" && Math.round(itemPriceCents) !== Math.round(addOn.priceCad * 100)) continue;
      if (typeof itemPriceCents !== "number" && amountOf(item.base_price_money) === 0) continue;
      return { serviceId: resolvedParent.serviceId, addOnKey: addOn.key, priceCents: typeof itemPriceCents === "number" ? itemPriceCents : Math.round(addOn.priceCad * 100) };
    }
  }

  const ref = matchServiceByName(labels, itemPriceCents);
  const resolvedRef = ref && typeof itemPriceCents === "number" ? { ...ref, priceCents: itemPriceCents } : ref;
  if (catalogId && resolvedRef) index.byVariationId.set(catalogId, resolvedRef);
  return resolvedRef ?? undefined;
}

function matchingAddOn(
  serviceId: string,
  modifier: NonNullable<NonNullable<SquareOrder["line_items"]>[number]["modifiers"]>[number],
  index: VariationIndex,
): ServiceAddOnKey | undefined {
  const service = serviceById.get(serviceId);
  const addOn = service?.addOn;
  if (!addOn) return undefined;
  const catalogModifier = modifier.catalog_object_id ? index.byModifierId.get(modifier.catalog_object_id) : undefined;
  const name = normalizeName(catalogModifier?.name || modifier.name || "");
  const addOnName = normalizeName(addOn.nameEn);
  const modifierQuantity = Math.max(1, Number(modifier.quantity) || 1);
  const unitCents = typeof catalogModifier?.priceCents === "number"
    ? catalogModifier.priceCents
    : typeof modifier.base_price_money?.amount === "number"
      ? modifier.base_price_money.amount
      : amountOf(modifier.total_price_money) / modifierQuantity;
  return name && (name === addOnName || name.includes(addOnName)) && Math.round(unitCents) === Math.round(addOn.priceCad * 100)
    ? addOn.key
    : undefined;
}

function selectionFromOrderItems(order: SquareOrder, index: VariationIndex, guestIndex?: number, requireGuestNotes = false): ServiceSelection | null {
  const allItems = order.line_items ?? [];
  const hasGuestNotes = allItems.some((item) => /\bGuest\s+\d+\b/i.test(item.note ?? ""));
  const items = guestIndex !== undefined && hasGuestNotes
    ? allItems.filter((item) => Number(item.note?.match(/\bGuest\s+(\d+)\b/i)?.[1]) === guestIndex + 1)
    : guestIndex !== undefined && requireGuestNotes && !hasGuestNotes ? [] : allItems;
  const serviceIds: string[] = [];
  const addOns: Record<string, ServiceAddOnKey> = {};
  for (const item of items) {
    const ref = resolveOrderItemRef(item, index, order);
    if (!ref) continue;
    if (!serviceIds.includes(ref.serviceId)) serviceIds.push(ref.serviceId);
    if (ref.addOnKey) addOns[ref.serviceId] = ref.addOnKey;
    for (const modifier of item.modifiers ?? []) {
      const addOnKey = matchingAddOn(ref.serviceId, modifier, index);
      if (addOnKey) addOns[ref.serviceId] = addOnKey;
    }
  }
  return serviceIds.length ? { serviceIds, addOns } : null;
}

type OrderLineItem = NonNullable<SquareOrder["line_items"]>[number];
type LineTechnicianResolver = (item: { catalogObjectId?: string; serviceId?: string; note?: string }) => string | undefined;

/**
 * Square stores the technician on each appointment segment. When one guest's segments name more than one
 * technician, this matches each paid line (by catalog variation, then by service) to its segment's technician.
 * Returns undefined for single-technician bookings so their records stay exactly as before.
 */
function segmentTechnicianResolver(booking: SyncBooking | undefined, staffNameById: Map<string, string>, index: VariationIndex): LineTechnicianResolver | undefined {
  const segments = (booking?.appointment_segments ?? []).flatMap((segment) => {
    const name = segment.team_member_id ? staffNameById.get(segment.team_member_id) : undefined;
    if (!name) return [];
    const variationId = segment.service_variation_id;
    return [{ name, variationId, serviceId: variationId ? index.byVariationId.get(variationId)?.serviceId : undefined }];
  });
  if (new Set(segments.map((segment) => segment.name)).size <= 1) return undefined;
  const used = new Set<number>();
  const take = (matches: (segment: (typeof segments)[number]) => boolean) => {
    const position = segments.findIndex((segment, segmentIndex) => !used.has(segmentIndex) && matches(segment));
    if (position < 0) return undefined;
    used.add(position);
    return segments[position].name;
  };
  return ({ catalogObjectId, serviceId, note }) => {
    const fromNote = note?.match(/Technician:\s*([^·;\n]+)/i)?.[1]?.trim();
    if (fromNote) return fromNote;
    return (catalogObjectId ? take((segment) => segment.variationId === catalogObjectId) : undefined)
      ?? (serviceId ? take((segment) => segment.serviceId === serviceId) : undefined);
  };
}

const serviceIdByDisplayName = new Map(allServices.flatMap((service) => {
  const names = [serviceDisplayName(service, "en"), serviceDisplayNameWithAddOn(service, "en")];
  return names.map((name) => [name, service.id] as const);
}));

/** Adds per-line technicians to saved services that have none yet; returns null when nothing changes. */
function tagServicesWithTechnicians(services: ReportServiceLine[], resolver: LineTechnicianResolver | undefined): ReportServiceLine[] | null {
  if (!resolver || services.some((line) => line.technician)) return null;
  let tagged = false;
  const next = services.map((line) => {
    const technician = resolver({ serviceId: serviceIdByDisplayName.get(line.name) });
    if (!technician) return line;
    tagged = true;
    return { ...line, technician };
  });
  return tagged ? next : null;
}

function orderReportServices(order: SquareOrder, index: VariationIndex, guestIndex?: number, requireGuestNotes = false, technicianOf?: LineTechnicianResolver): ReportServiceLine[] {
  const allItems = order.line_items ?? [];
  const hasGuestNotes = allItems.some((item) => /\bGuest\s+\d+\b/i.test(item.note ?? ""));
  const items = guestIndex !== undefined && hasGuestNotes
    ? allItems.filter((item) => Number(item.note?.match(/\bGuest\s+(\d+)\b/i)?.[1]) === guestIndex + 1)
    : guestIndex !== undefined && requireGuestNotes && !hasGuestNotes ? [] : allItems;
  const services: ReportServiceLine[] = [];
  const provisionalParents = new Set<ReportServiceLine>();

  for (const item of items as OrderLineItem[]) {
    const ref = resolveOrderItemRef(item, index, order);
    const service = ref ? serviceById.get(ref.serviceId) : undefined;
    const lineTechnician = ref?.addOnKey ? undefined : technicianOf?.({ catalogObjectId: item.catalog_object_id, serviceId: ref?.serviceId, note: item.note });
    const technicianField = lineTechnician ? { technician: lineTechnician } : {};
    const quantity = Math.max(1, Number(item.quantity) || 1);
    const modifierTotalCents = (item.modifiers ?? []).reduce((sum, modifier) => {
      const modifierQuantity = Math.max(1, Number(modifier.quantity) || 1);
      const modifierCents = typeof modifier.total_price_money?.amount === "number"
        ? modifier.total_price_money.amount
        : (modifier.base_price_money?.amount ?? 0) * modifierQuantity;
      return sum + modifierCents;
    }, 0);
    const unitPriceCents = typeof item.base_price_money?.amount === "number"
      ? item.base_price_money.amount
      : typeof item.total_money?.amount === "number"
        ? Math.max(0, item.total_money.amount - modifierTotalCents) / quantity
        : ref?.priceCents ?? Math.round(((ref?.addOnKey ? service?.addOn?.priceCad : service?.price) ?? 0) * 100);
    const amount = unitPriceCents * quantity / 100;
    const modifiers: ReportModifier[] = (item.modifiers ?? []).map((modifier) => {
      const catalogModifier = modifier.catalog_object_id ? index.byModifierId.get(modifier.catalog_object_id) : undefined;
      const modifierQuantity = Math.max(1, Number(modifier.quantity) || 1);
      const modifierCents = typeof modifier.total_price_money?.amount === "number"
        ? modifier.total_price_money.amount
        : (typeof modifier.base_price_money?.amount === "number" ? modifier.base_price_money.amount : catalogModifier?.priceCents ?? 0) * modifierQuantity;
      const addOnKey = service ? matchingAddOn(service.id, modifier, index) : undefined;
      const addOn = addOnKey ? service?.addOn : undefined;
      return {
        name: addOn?.nameEn ?? (modifier.name || catalogModifier?.name || "Square modifier"),
        amount: modifierCents / 100,
        ...(addOn ? { durationMinutes: addOn.durationMinutes } : {}),
      };
    });

    if (ref?.addOnKey && service?.addOn) {
      const baseName = serviceDisplayName(service, "en");
      const parent = services.find((line) => line.name === baseName);
      const addOn = { name: service.addOn.nameEn, amount, durationMinutes: service.addOn.durationMinutes };
      if (parent) parent.modifiers = [...(parent.modifiers ?? []), addOn, ...modifiers];
      else {
        const provisionalParent: ReportServiceLine = { name: baseName, amount: service.priceCad, durationMinutes: service.durationMinutes, modifiers: [addOn, ...modifiers] };
        services.push(provisionalParent);
        provisionalParents.add(provisionalParent);
      }
      continue;
    }

    if (service) {
      const provisionalParent = services.find((line) => provisionalParents.has(line) && line.name === serviceDisplayName(service, "en"));
      if (provisionalParent) {
        provisionalParent.amount = amount;
        provisionalParent.durationMinutes = service.durationMinutes;
        provisionalParent.modifiers = [...(provisionalParent.modifiers ?? []), ...modifiers];
        if (lineTechnician && !provisionalParent.technician) provisionalParent.technician = lineTechnician;
        provisionalParents.delete(provisionalParent);
        continue;
      }
    }
    services.push({
      name: service ? serviceDisplayNameWithAddOn(service, "en") : [item.name, item.variation_name].filter(Boolean).join(" · ") || "Square sale",
      amount,
      ...(service ? { durationMinutes: service.durationMinutes } : {}),
      ...(modifiers.length ? { modifiers } : {}),
      ...technicianField,
    });
  }
  return normalizeReportServices(services);
}

/** Pass the summed payment tip_money when known; it is Square's exact tip for the sale. */
function summarizeOrder(order: SquareOrder, paymentTipCents?: number, paymentRecords: SquarePaymentRecord[] = [], savedCard?: { cardBrand?: string | null; cardLast4?: string | null; cardEntryMethod?: string | null }): SquarePaymentSummary {
  const totalCents = amountOf(order.total_money);
  const taxTotalCents = amountOf(order.total_tax_money);
  const tipChargeCents = (order.service_charges ?? [])
    .filter((charge) => /tip|pourboire/i.test(charge.name ?? ""))
    .reduce((sum, charge) => sum + amountOf(charge.applied_money ?? charge.total_money), 0);
  // Square reports card tips on each tender and usually mirrors them in total_tip_money; take the larger to avoid double counting.
  const tenderTipCents = (order.tenders ?? []).reduce((sum, tender) => sum + amountOf(tender.tip_money), 0);
  const tipCents = (typeof paymentTipCents === "number" ? paymentTipCents : Math.max(amountOf(order.total_tip_money), tenderTipCents)) + tipChargeCents;
  const subtotalCents = Math.max(0, totalCents - taxTotalCents - tipCents);
  const appliedTax = (percent: number) => order.taxes?.find((tax) => Number(tax.percentage) === percent)?.applied_money;
  const tpsApplied = appliedTax(5);
  const tvqApplied = appliedTax(9.975);
  const tpsCents = tpsApplied && tvqApplied ? amountOf(tpsApplied) : taxCents(subtotalCents).tpsCents;
  let tvqCents = tpsApplied && tvqApplied ? amountOf(tvqApplied) : taxCents(subtotalCents).tvqCents;
  if (tpsCents + tvqCents !== taxTotalCents) tvqCents = Math.max(0, taxTotalCents - tpsCents);
  const tenderTypes = new Set((order.tenders ?? []).map((tender) => tender.type));
  const paymentCardDetails = paymentRecords.find((payment) => payment.card_details)?.card_details;
  const tenderCardDetails = (order.tenders ?? []).find((tender) => tender.card_details)?.card_details;
  const cardDetails = paymentCardDetails ?? tenderCardDetails;
  const card = cardDetails?.card ?? tenderCardDetails?.card;
  const cardBrand = card?.card_brand ?? tenderCardDetails?.card?.card_brand ?? savedCard?.cardBrand ?? undefined;
  const cardLast4 = card?.last_4 ?? tenderCardDetails?.card?.last_4 ?? savedCard?.cardLast4 ?? undefined;
  const cardEntryMethod = cardDetails?.entry_method ?? tenderCardDetails?.entry_method ?? savedCard?.cardEntryMethod ?? undefined;
  return {
    orderId: order.id,
    paidAt: order.closed_at ?? order.updated_at ?? order.created_at ?? new Date().toISOString(),
    paymentMethod: tenderTypes.has("CASH") && !tenderTypes.has("CARD") ? "Cash" : "Card",
    ...(cardBrand ? { cardBrand } : {}),
    ...(cardLast4 ? { cardLast4 } : {}),
    ...(cardEntryMethod ? { cardEntryMethod } : {}),
    subtotalCents,
    discountCents: amountOf(order.total_discount_money),
    tpsCents,
    tvqCents,
    tipCents,
    totalCents,
  };
}

type MatchContext = {
  /** Square order id → booking id already saved in Neon (e.g. a manual "Mark Paid" with an order id). */
  claimed: Map<string, string>;
  expectedBeforeTipCents: Map<string, number>;
  customersOf: (order: SquareOrder) => Set<string | undefined>;
  /** true: same person by id, name or phone; false: a different known person; undefined: order has no customer. */
  sameCustomer: (order: SquareOrder, customerId: string) => boolean | undefined;
  teamMembersOf: (order: SquareOrder) => Set<string>;
  tipOf: (order: SquareOrder) => number;
};

const orderTime = (order: SquareOrder) => Date.parse(order.closed_at ?? order.created_at ?? "");

/**
 * Square does not link Appointments checkouts to bookings. Match in order of confidence:
 * an order id saved in Neon, our reference id, the booking's customer, then the booked price within a time window.
 */
function matchOrders(groups: BookingGroup[], orders: SquareOrder[], context: MatchContext) {
  const matches = new Map<string, { order: SquareOrder; byReference: boolean }>();
  const used = new Set<string>();
  const available = (order: SquareOrder, groupId: string) => !used.has(order.id) && (!context.claimed.has(order.id) || context.claimed.get(order.id) === groupId);
  const take = (groupId: string, order: SquareOrder | undefined, byReference: boolean) => {
    if (!order) return;
    used.add(order.id);
    matches.set(groupId, { order, byReference });
  };
  for (const group of groups) {
    take(group.primaryId, orders.find((item) => !used.has(item.id) && context.claimed.get(item.id) === group.primaryId), true);
  }
  for (const group of groups) {
    if (matches.has(group.primaryId)) continue;
    const refs = new Set(group.bookings.flatMap((booking) => [booking.id, booking.id.slice(-40)]).concat(group.key, group.key.slice(-40)));
    take(group.primaryId, orders.find((item) => available(item, group.primaryId) && ((item.reference_id && refs.has(item.reference_id)) || (item.metadata?.booking_id && refs.has(item.metadata.booking_id)))), true);
  }
  const byStart = [...groups].sort((left, right) => (left.bookings[0].start_at ?? "").localeCompare(right.bookings[0].start_at ?? ""));
  for (const group of byStart) {
    if (matches.has(group.primaryId)) continue;
    const customerId = group.bookings.find((booking) => booking.customer_id)?.customer_id;
    const startTime = Date.parse(group.bookings[0].start_at ?? "");
    if (!customerId || !Number.isFinite(startTime)) continue;
    take(group.primaryId, orders.find((item) => {
      if (!available(item, group.primaryId)) return false;
      const closedAt = orderTime(item);
      return context.sameCustomer(item, customerId) === true && closedAt >= startTime - EARLY_CHECKOUT_WINDOW_MS && closedAt <= startTime + LATE_CHECKOUT_WINDOW_MS;
    }), false);
  }
  // The technician who took the payment, closest to the appointment time, when the order names no other client.
  for (const group of byStart) {
    if (matches.has(group.primaryId)) continue;
    const startTime = Date.parse(group.bookings[0].start_at ?? "");
    const technicians = new Set(group.bookings.flatMap((booking) => (booking.appointment_segments ?? []).flatMap((segment) => segment.team_member_id ? [segment.team_member_id] : [])));
    if (technicians.size === 0 || !Number.isFinite(startTime)) continue;
    const customerId = group.bookings.find((booking) => booking.customer_id)?.customer_id;
    const candidates = orders.filter((item) => {
      if (!available(item, group.primaryId) || item.reference_id || item.metadata?.booking_id) return false;
      if (customerId && context.sameCustomer(item, customerId) === false) return false;
      if (![...context.teamMembersOf(item)].some((id) => technicians.has(id))) return false;
      const closedAt = orderTime(item);
      return closedAt >= startTime - AMOUNT_MATCH_EARLY_MS && closedAt <= startTime + AMOUNT_MATCH_LATE_MS;
    }).sort((left, right) => Math.abs(orderTime(left) - startTime) - Math.abs(orderTime(right) - startTime));
    take(group.primaryId, candidates[0], false);
  }
  for (const group of byStart) {
    if (matches.has(group.primaryId)) continue;
    const expected = context.expectedBeforeTipCents.get(group.primaryId) ?? 0;
    const startTime = Date.parse(group.bookings[0].start_at ?? "");
    if (expected <= 0 || !Number.isFinite(startTime)) continue;
    const customerId = group.bookings.find((booking) => booking.customer_id)?.customer_id;
    const tolerance = Math.max(100, Math.round(expected * 0.03));
    const candidates = orders.filter((item) => {
      if (!available(item, group.primaryId) || item.reference_id || item.metadata?.booking_id) return false;
      if (customerId && context.sameCustomer(item, customerId) === false) return false;
      const closedAt = orderTime(item);
      if (!(closedAt >= startTime - AMOUNT_MATCH_EARLY_MS && closedAt <= startTime + AMOUNT_MATCH_LATE_MS)) return false;
      return Math.abs(amountOf(item.total_money) - context.tipOf(item) - expected) <= tolerance;
    }).sort((left, right) => Math.abs(orderTime(left) - startTime) - Math.abs(orderTime(right) - startTime));
    take(group.primaryId, candidates[0], false);
  }
  return matches;
}

/** Splits a cent amount by weight so the parts always add back up to the exact total. */
function allocate(totalCents: number, weights: number[]) {
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  let allocated = 0;
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return totalCents - allocated;
    const share = Math.round(totalCents * (weightTotal > 0 ? weight / weightTotal : 1 / weights.length));
    allocated += share;
    return share;
  });
}

const toAmount = (cents: number) => (cents / 100).toFixed(2);

/**
 * Finds the completed Square order for each booking group, rebuilds the bill from the final services
 * (serviceTree prices, combo rule, TPS/TVQ) and stores Square's exact paid amounts as the Neon checkout.
 */
export async function reconcileSquareCheckouts(
  groups: BookingGroup[],
  index: VariationIndex,
  staffNameById: Map<string, string>,
  ordersFrom: Date,
  ordersTo: Date,
  options: ReconcileOptions = {},
): Promise<Map<string, ReconciledCheckout>> {
  const results = new Map<string, ReconciledCheckout>();
  if (groups.length === 0 && !options.walkInWindow) return results;
  const window = normalizeSearchWindow(ordersFrom, ordersTo);
  const [searchedOrders, listedPayments] = window
    ? await Promise.all([searchCompletedOrders(window.startAt, window.endAt), listCompletedPayments(window.startAt, window.endAt)])
    : [[], []];
  const paymentsById = new Map(listedPayments.map((payment) => [payment.id, payment]));
  if (options.eventPayment?.status === "COMPLETED" && options.eventPayment.order_id) {
    paymentsById.set(options.eventPayment.id, options.eventPayment);
  }
  const payments = [...paymentsById.values()];
  const paymentsByOrder = new Map<string, SquarePaymentRecord[]>();
  for (const payment of payments) {
    if (payment.order_id) paymentsByOrder.set(payment.order_id, [...(paymentsByOrder.get(payment.order_id) ?? []), payment]);
  }
  const searchedIds = new Set(searchedOrders.map((order) => order.id));
  const orders = [...searchedOrders, ...await batchRetrieveOrders([...paymentsByOrder.keys()].filter((id) => !searchedIds.has(id)))];
  if (options.stats) options.stats.cardPayments = payments.filter(isCardPayment).length;
  if (orders.length === 0) return results;
  const paymentTip = (order: SquareOrder) => {
    const list = paymentsByOrder.get(order.id);
    return list?.length ? list.reduce((sum, payment) => sum + amountOf(payment.tip_money), 0) : undefined;
  };

  const claimedRows = await reportsDb.select({ bookingId: serviceRevenueReports.bookingId, squareOrderId: serviceRevenueReports.squareOrderId }).from(serviceRevenueReports).where(and(
    eq(serviceRevenueReports.userId, REPORT_USER_ID),
    inArray(serviceRevenueReports.squareOrderId, orders.map((order) => order.id)),
  ));
  const claimed = new Map(claimedRows.flatMap((row) => row.squareOrderId && !row.bookingId.startsWith(WALK_IN_BOOKING_PREFIX) ? [[row.squareOrderId, row.bookingId] as const] : []));

  await extendVariationIndex(index, segmentVariationIds(groups.flatMap((group) => group.bookings)));
  const expectedBeforeTipCents = new Map(groups.map((group) => {
    const selections = group.bookings.map((booking) => resolveBookingSelection(booking, index));
    return [group.primaryId, calculateBill({ selections: selections.map((item) => item.serviceIds), addOns: selections.map((item) => item.addOns) }).totalBeforeTipCents] as const;
  }));
  const customersOf = (order: SquareOrder) => new Set([order.customer_id, ...(order.tenders ?? []).map((tender) => tender.customer_id), ...(paymentsByOrder.get(order.id) ?? []).map((payment) => payment.customer_id)]);
  const customerIds = new Set<string>();
  for (const group of groups) for (const booking of group.bookings) if (booking.customer_id) customerIds.add(booking.customer_id);
  for (const order of orders) for (const id of customersOf(order)) if (id) customerIds.add(id);
  const customerKeys = await loadCustomerKeys([...customerIds]);
  const samePerson = (left: string, right: string) => {
    if (left === right) return true;
    const a = customerKeys.get(left);
    const b = customerKeys.get(right);
    if (!a || !b) return undefined;
    return Boolean((a.phone && a.phone === b.phone) || (a.name && a.name === b.name));
  };
  const matches = matchOrders(groups, orders, {
    claimed,
    expectedBeforeTipCents,
    customersOf,
    sameCustomer: (order, customerId) => {
      const ids = [...customersOf(order)].filter((id): id is string => Boolean(id));
      if (ids.length === 0) return undefined;
      const results = ids.map((id) => samePerson(id, customerId));
      if (results.includes(true)) return true;
      return results.every((result) => result === false) ? false : undefined;
    },
    teamMembersOf: (order) => new Set((paymentsByOrder.get(order.id) ?? []).flatMap((payment) => payment.team_member_id ? [payment.team_member_id] : [])),
    tipOf: (order) => summarizeOrder(order, paymentTip(order)).tipCents,
  });

  const unmatchedOrders = orders.filter((order) => !Array.from(matches.values()).some((match) => match.order.id === order.id));
  await extendVariationIndex(index, [...Array.from(matches.values()).map(({ order }) => order), ...(options.walkInWindow ? unmatchedOrders : [])]
    .flatMap((order) => (order.line_items ?? []).flatMap((item) => [
      ...(item.catalog_object_id ? [item.catalog_object_id] : []),
      ...(item.modifiers ?? []).flatMap((modifier) => modifier.catalog_object_id ? [modifier.catalog_object_id] : []),
    ])));
  // Deleted or older catalog versions are not retrievable, but the paid order still names each line.
  for (const order of orders) {
    for (const item of order.line_items ?? []) {
      if (!item.catalog_object_id || index.byVariationId.has(item.catalog_object_id)) continue;
      const ref = matchServiceByName([item.variation_name ?? "", item.name ?? ""], item.base_price_money?.amount);
      if (ref) index.byVariationId.set(item.catalog_object_id, ref);
    }
  }

  const existingRows = matches.size === 0 ? [] : await reportsDb.select().from(serviceRevenueReports).where(and(
    eq(serviceRevenueReports.userId, REPORT_USER_ID),
    inArray(serviceRevenueReports.bookingId, Array.from(matches.keys())),
  ));

  for (const group of groups) {
    const match = matches.get(group.primaryId);
    if (!match) continue;
    const bookingRows = existingRows.filter((row) => row.bookingId === group.primaryId);
    // A checkout saved in /admin (cash, or linked to another order) wins over a customer or amount guess.
    if (!match.byReference && bookingRows.length > 0 && bookingRows.every((row) => row.squareOrderId !== match.order.id)) continue;

    const savedCard = bookingRows.find((row) => row.guestIndex === 0) ?? bookingRows[0];
    const payment = summarizeOrder(match.order, paymentTip(match.order), paymentsByOrder.get(match.order.id) ?? [], savedCard);
    const source = checkoutSource(match.order, group.bookings);
    if (bookingRows.length > 0 && bookingRows.every((row) => row.squareOrderId === match.order.id)) {
      if (bookingRows.some((row) => row.source !== source)) {
        await reportsDb.update(serviceRevenueReports).set({ source, updatedAt: new Date() }).where(and(
          eq(serviceRevenueReports.userId, REPORT_USER_ID),
          eq(serviceRevenueReports.bookingId, group.primaryId),
        ));
      }
      // The checkout was saved in /admin before Square finished the payment (e.g. tip entered on the
      // terminal afterwards). Keep the owner's services and technicians, but bring card tips up to date.
      const orderedRows = [...bookingRows].sort((left, right) => left.guestIndex - right.guestIndex);
      const linkedTipShares = allocate(payment.tipCents, orderedRows.map((row) => Math.round(Number(row.serviceSubtotal) * 100)));
      for (const [rowIndex, row] of orderedRows.entries()) {
        const changes: Partial<typeof serviceRevenueReports.$inferInsert> = {};
        if (payment.paymentMethod === "Card" && row.paymentMethod === "Card") {
          const tip = toAmount(linkedTipShares[rowIndex] ?? 0);
          if (Number(row.tipAmount) !== Number(tip) || row.squareTipAmount === null || Number(row.squareTipAmount) !== Number(tip)) {
            changes.tipAmount = tip;
            changes.squareTipAmount = tip;
          }
          if (!row.cardBrand && payment.cardBrand) changes.cardBrand = payment.cardBrand;
          if (!row.cardLast4 && payment.cardLast4) changes.cardLast4 = payment.cardLast4;
          if (!row.cardEntryMethod && payment.cardEntryMethod) changes.cardEntryMethod = payment.cardEntryMethod;
        }
        const tagged = tagServicesWithTechnicians(row.services, segmentTechnicianResolver(group.bookings[row.guestIndex], staffNameById, index));
        if (tagged) changes.services = tagged;
        if (Object.keys(changes).length === 0) continue;
        console.log("[square-sync] Updating linked checkout", { bookingId: group.primaryId, guestIndex: row.guestIndex, fields: Object.keys(changes) });
        await reportsDb.update(serviceRevenueReports).set({ ...changes, updatedAt: new Date() }).where(and(
          eq(serviceRevenueReports.userId, REPORT_USER_ID),
          eq(serviceRevenueReports.bookingId, group.primaryId),
          eq(serviceRevenueReports.guestIndex, row.guestIndex),
        ));
      }
      const selections = group.bookings.map((booking) => resolveBookingSelection(booking, index));
      results.set(group.primaryId, {
        bookingId: group.primaryId,
        serviceIds: selections.map((item) => item.serviceIds),
        addOns: selections.map((item) => item.addOns),
        payment,
      });
      continue;
    }
    const orderGuestIndices = group.bookings.map((booking, index) =>
      Math.max(0, Number(booking.seller_note?.match(GROUP_MARKER)?.[2] ?? index + 1) - 1),
    );
    const orderServicesByGuest = orderGuestIndices.map((orderGuestIndex, bookingIndex) =>
      orderReportServices(match.order, index, orderGuestIndex, group.bookings.length > 1, segmentTechnicianResolver(group.bookings[bookingIndex], staffNameById, index)),
    );
    const orderWeights = orderServicesByGuest.map((services) => services.reduce((total, service) =>
      total + Math.round((service.amount + (service.modifiers ?? []).reduce((sum, modifier) => sum + modifier.amount, 0)) * 100), 0),
    );
    const hasOrderWeights = orderWeights.some((weight) => weight > 0);
    const selections = group.bookings.map((booking, bookingIndex) =>
      selectionFromOrderItems(match.order, index, orderGuestIndices[bookingIndex], group.bookings.length > 1) ?? resolveBookingSelection(booking, index),
    );
    const bill = calculateBill({ selections: selections.map((item) => item.serviceIds), addOns: selections.map((item) => item.addOns), tipChoice: "custom", customTipCents: payment.tipCents });
    const allocationWeights = hasOrderWeights ? orderWeights : bill.guestSubtotalCents;
    const subtotalShares = allocate(payment.subtotalCents, allocationWeights);
    const tipShares = allocate(payment.tipCents, subtotalShares);
    const transactedAt = new Date(payment.paidAt);

    for (const [guestIndex, booking] of group.bookings.entries()) {
      const lines = bill.guestLines[guestIndex] ?? [];
      const fallbackTechnicianOf = segmentTechnicianResolver(booking, staffNameById, index);
      const fallbackServices: ReportServiceLine[] = lines.map((line) => {
        const service = serviceById.get(line.serviceId);
        const lineTechnician = fallbackTechnicianOf?.({ serviceId: line.serviceId });
        return {
          ...(lineTechnician ? { technician: lineTechnician } : {}),
          name: service ? serviceDisplayNameWithAddOn(service, "en") : line.nameEn,
          amount: line.basePriceCents / 100,
          ...(service ? { durationMinutes: service.durationMinutes } : {}),
          ...(line.addOnPriceCents > 0 ? { modifiers: [{ name: line.addOnNameEn ?? "Add-on", amount: line.addOnPriceCents / 100, ...(service?.addOn ? { durationMinutes: service.addOn.durationMinutes } : {}) }] } : {}),
        };
      });
      const services = orderServicesByGuest[guestIndex] ?? [];
      if (services.length === 0) services.push(...fallbackServices);
      const technicianId = booking.appointment_segments?.find((segment) => segment.team_member_id)?.team_member_id;
      const record = {
        id: createHash("sha256").update(`${group.primaryId}:${guestIndex}`).digest("hex"),
        userId: REPORT_USER_ID,
        bookingId: group.primaryId,
        guestIndex,
        transactedAt,
        businessDate: torontoDate(transactedAt),
        guestName: bookingRows.find((row) => row.guestIndex === guestIndex)?.guestName ?? (guestIndex === 0 ? "Square customer" : `Guest ${guestIndex + 1}`),
        technician: (technicianId && staffNameById.get(technicianId)) || "Unassigned",
        services,
        serviceSubtotal: toAmount(subtotalShares[guestIndex] ?? 0),
        tipAmount: toAmount(tipShares[guestIndex] ?? 0),
        paymentMethod: payment.paymentMethod,
        cardBrand: payment.cardBrand ?? null,
        cardLast4: payment.cardLast4 ?? null,
        cardEntryMethod: payment.cardEntryMethod ?? null,
        squareOrderId: payment.orderId,
        squareTipAmount: toAmount(tipShares[guestIndex] ?? 0),
        discountAmount: toAmount(Math.max(0, (allocationWeights[guestIndex] ?? 0) - (subtotalShares[guestIndex] ?? 0))),
        appointmentAt: booking.start_at ? new Date(booking.start_at) : null,
        source,
        updatedAt: new Date(),
      };
      const current = bookingRows.find((row) => row.guestIndex === guestIndex);
      const unchanged = current
        && current.squareOrderId === record.squareOrderId
        && current.source === record.source
        && Number(current.serviceSubtotal) === Number(record.serviceSubtotal)
        && Number(current.tipAmount) === Number(record.tipAmount)
        && current.paymentMethod === record.paymentMethod
        && current.cardBrand === record.cardBrand
        && current.cardLast4 === record.cardLast4
        && current.cardEntryMethod === record.cardEntryMethod
        && JSON.stringify(current.services) === JSON.stringify(record.services);
      if (unchanged) continue;
      const { id: _id, userId: _userId, bookingId: _bookingId, guestIndex: _guestIndex, ...changes } = record;
      await reportsDb.insert(serviceRevenueReports).values(record).onConflictDoUpdate({
        target: [serviceRevenueReports.userId, serviceRevenueReports.bookingId, serviceRevenueReports.guestIndex],
        set: changes,
      });
    }
    if (bookingRows.some((row) => row.guestIndex >= group.bookings.length)) {
      await reportsDb.delete(serviceRevenueReports).where(and(
        eq(serviceRevenueReports.userId, REPORT_USER_ID),
        eq(serviceRevenueReports.bookingId, group.primaryId),
        gte(serviceRevenueReports.guestIndex, group.bookings.length),
      ));
    }

    results.set(group.primaryId, {
      bookingId: group.primaryId,
      serviceIds: selections.map((item) => item.serviceIds),
      addOns: selections.map((item) => item.addOns),
      payment,
    });
  }

  // An order now tied to a booking no longer needs its walk-in placeholder.
  const linkedOrderIds = [...Array.from(results.values()).map((result) => result.payment.orderId), ...claimed.keys()];
  if (linkedOrderIds.length > 0) {
    await reportsDb.delete(serviceRevenueReports).where(and(
      eq(serviceRevenueReports.userId, REPORT_USER_ID),
      inArray(serviceRevenueReports.bookingId, linkedOrderIds.map(walkInBookingId)),
    ));
  }
  if (options.walkInWindow) {
    const linked = new Set(linkedOrderIds);
    const walkInOrders = orders.filter((order) => {
      if (linked.has(order.id) || Array.from(matches.values()).some((match) => match.order.id === order.id) || order.reference_id || order.metadata?.booking_id) return false;
      const orderPayments = paymentsByOrder.get(order.id) ?? [];
      if (!orderPayments.some(isCardPayment)) return false;
      const paidAt = Date.parse(order.closed_at ?? orderPayments[0]?.created_at ?? order.created_at ?? "");
      return paidAt >= options.walkInWindow!.start.getTime() && paidAt < options.walkInWindow!.end.getTime();
    });
    const existingWalkIns = walkInOrders.length === 0 ? [] : await reportsDb.select().from(serviceRevenueReports).where(and(
      eq(serviceRevenueReports.userId, REPORT_USER_ID),
      inArray(serviceRevenueReports.bookingId, walkInOrders.map((order) => walkInBookingId(order.id))),
    ));
    for (const order of walkInOrders) {
      const orderPayments = paymentsByOrder.get(order.id) ?? [];
      const bookingId = walkInBookingId(order.id);
      const current = existingWalkIns.find((row) => row.bookingId === bookingId);
      const payment = summarizeOrder(order, paymentTip(order), orderPayments, current);
      const technicianId = orderPayments.find((item) => item.team_member_id)?.team_member_id;
      const squareTechnician = technicianId ? staffNameById.get(technicianId) : undefined;
      const transactedAt = new Date(order.closed_at ?? orderPayments[0]?.created_at ?? order.created_at ?? Date.now());
      const services = orderReportServices(order, index);
      const record = {
        id: createHash("sha256").update(`${bookingId}:0`).digest("hex"),
        userId: REPORT_USER_ID,
        bookingId,
        guestIndex: 0,
        transactedAt,
        businessDate: torontoDate(transactedAt),
        guestName: current?.guestName ?? "Walk-in (Square)",
        // A technician the owner assigned in /admin is kept unless Square names one.
        technician: squareTechnician || current?.technician || "Unassigned",
        services,
        serviceSubtotal: toAmount(payment.subtotalCents),
        tipAmount: toAmount(payment.tipCents),
        paymentMethod: payment.paymentMethod,
        cardBrand: payment.cardBrand ?? null,
        cardLast4: payment.cardLast4 ?? null,
        cardEntryMethod: payment.cardEntryMethod ?? null,
        squareOrderId: order.id,
        squareTipAmount: toAmount(payment.tipCents),
        discountAmount: toAmount(payment.discountCents),
        appointmentAt: null,
        source: checkoutSource(order),
        updatedAt: new Date(),
      };
      const { id: _id, userId: _userId, bookingId: _bookingId, guestIndex: _guestIndex, ...changes } = record;
      await reportsDb.insert(serviceRevenueReports).values(record).onConflictDoUpdate({
        target: [serviceRevenueReports.userId, serviceRevenueReports.bookingId, serviceRevenueReports.guestIndex],
        set: changes,
      });
      if (options.stats) options.stats.walkIns++;
    }
  }
  return results;
}

export type ReconcileStats = { cardPayments: number; matched: number; walkIns: number };
type ReconcileOptions = { walkInWindow?: { start: Date; end: Date }; stats?: ReconcileStats; eventPayment?: SquarePaymentRecord };

/**
 * Re-reads one business day (America/Toronto) from Square — bookings, completed orders and v2/payments —
 * and reconciles its checkouts into Neon. Unmatched card payments become walk-in records.
 */
export async function syncSquareDate(date: string, { walkIns = true, eventPayment }: { walkIns?: boolean; eventPayment?: SquarePaymentRecord } = {}) {
  const [bookings, roster, index] = await Promise.all([fetchDayBookings(date), getStaffRoster(ADMIN_LOCATION_ID), loadVariationIndex()]);
  const dayStart = torontoMidnightUtc(date);
  const dayEnd = torontoMidnightUtc(nextDate(date));
  const stats: ReconcileStats & { appointments: number } = { appointments: bookings.length, cardPayments: 0, matched: 0, walkIns: 0 };
  const reconciled = await reconcileSquareCheckouts(
    groupSquareBookings(bookings),
    index,
    new Map(roster.map((member) => [member.teamMemberId, member.name])),
    new Date(dayStart.getTime() - EARLY_CHECKOUT_WINDOW_MS),
    new Date(dayEnd.getTime() + LATE_CHECKOUT_WINDOW_MS),
    { walkInWindow: walkIns ? { start: dayStart, end: dayEnd } : undefined, stats, eventPayment },
  );
  stats.matched = reconciled.size;
  return { reconciled, stats };
}

export async function reconcileSquareDate(date: string) {
  return (await syncSquareDate(date)).reconciled;
}

/** Reconciles a paid combined order directly to its primary booking so the admin drawer sees it as paid. */
export async function reconcileMergedSquareOrder(orderId: string, eventPayment?: SquarePaymentRecord) {
  const mergeRows = await reportsDb.select({
    primaryBookingId: appointmentBillMerges.primaryBookingId,
    secondaryBookingId: appointmentBillMerges.secondaryBookingId,
    primaryGuestCount: appointmentBillMerges.primaryGuestCount,
    secondaryGuestCount: appointmentBillMerges.secondaryGuestCount,
    combinedSquareOrderId: appointmentBillMerges.combinedSquareOrderId,
  }).from(appointmentBillMerges).where(and(
    eq(appointmentBillMerges.userId, REPORT_USER_ID),
    eq(appointmentBillMerges.combinedSquareOrderId, orderId),
  )).orderBy(asc(appointmentBillMerges.createdAt), asc(appointmentBillMerges.secondaryBookingId));
  if (mergeRows.length === 0) return false;

  const result = await squareRequest<{ order?: SquareOrder }>(`/orders/${encodeURIComponent(orderId)}`);
  const order = result.order;
  if (!order || order.id !== orderId || order.state === "CANCELED" || (order.location_id && order.location_id !== (process.env.SQUARE_LOCATION_ID || ADMIN_LOCATION_ID))) return false;
  const createdAt = new Date(order.created_at ?? order.updated_at ?? Date.now());
  const paymentWindow = normalizeSearchWindow(new Date(createdAt.getTime() - 24 * 60 * 60 * 1000), new Date());
  const paymentRecords = paymentWindow ? await listCompletedPayments(paymentWindow.startAt, paymentWindow.endAt) : [];
  const matchingPayments = new Map(paymentRecords.filter((payment) => payment.order_id === orderId).map((payment) => [payment.id, payment]));
  if (eventPayment?.order_id === orderId && eventPayment.status === "COMPLETED") matchingPayments.set(eventPayment.id, eventPayment);
  const payments = [...matchingPayments.values()];
  if (payments.length === 0 && order.state !== "COMPLETED") return false;

  const tipFromPayments = payments.length ? payments.reduce((sum, payment) => sum + amountOf(payment.tip_money), 0) : undefined;
  const payment = summarizeOrder(order, tipFromPayments, payments);
  const index = await extendVariationIndex(await loadVariationIndex(), (order.line_items ?? []).flatMap((item) => [
    ...(item.catalog_object_id ? [item.catalog_object_id] : []),
    ...(item.modifiers ?? []).flatMap((modifier) => modifier.catalog_object_id ? [modifier.catalog_object_id] : []),
  ]));
  const guestCount = Math.max(1, mergeRows[0].primaryGuestCount) + mergeRows.reduce((sum, row) => sum + Math.max(1, row.secondaryGuestCount), 0);
  const guestServices = Array.from({ length: guestCount }, (_, guestIndex) => orderReportServices(order, index, guestIndex, guestCount > 1));
  const weights = guestServices.map((services) => services.reduce((sum, service) => sum + Math.round((service.amount + (service.modifiers ?? []).reduce((modifierSum, modifier) => modifierSum + modifier.amount, 0)) * 100), 0));
  const subtotalShares = allocate(payment.subtotalCents, weights);
  const tipShares = allocate(payment.tipCents, subtotalShares);
  const discountShares = allocate(payment.discountCents, weights);
  const paymentTimes = payments.map((item) => item.created_at).filter((value): value is string => Boolean(value)).sort();
  const paidAt = paymentTimes[paymentTimes.length - 1] ?? order.closed_at ?? order.updated_at ?? order.created_at ?? new Date().toISOString();
  const transactedAt = new Date(paidAt);
  const cardPaid = payments.some(isCardPayment) || (order.tenders ?? []).some((tender) => tender.type === "CARD");
  const paymentMethod = cardPaid ? "Card" : "Cash";
  const primaryBookingId = mergeRows[0].primaryBookingId;
  const pickupName = order.fulfillments?.[0]?.pickup_details?.recipient?.display_name ?? "";
  const namesByAppointment = await Promise.all([
    { bookingId: primaryBookingId, guestCount: Math.max(1, mergeRows[0].primaryGuestCount), primary: true },
    ...mergeRows.map((row) => ({ bookingId: row.secondaryBookingId, guestCount: Math.max(1, row.secondaryGuestCount), primary: false })),
  ].map(async ({ bookingId, guestCount: appointmentGuestCount, primary }) => {
    let booking: SyncBooking | undefined;
    try { booking = (await squareRequest<{ booking?: SyncBooking }>(`/bookings/${encodeURIComponent(bookingId)}`)).booking; } catch { booking = undefined; }
    let customer: SquareCustomer | null = null;
    if (booking?.customer_id) {
      try { customer = (await squareRequest<{ customer?: SquareCustomer }>(`/customers/${encodeURIComponent(booking.customer_id)}`)).customer ?? null; } catch { customer = null; }
    }
    const name = [customer?.given_name, customer?.family_name].filter(Boolean).join(" ") || (primary ? pickupName : "");
    return {
      booking,
      names: Array.from({ length: appointmentGuestCount }, (_, index) => index === 0
        ? name
        : name ? `Guest ${index + 1} with ${name}` : ""),
    };
  }));
  const guestNames = namesByAppointment.flatMap((entry) => entry.names).map((name, index) => name || `Guest ${index + 1}`);
  const source = checkoutSource(order, namesByAppointment.map((entry) => entry.booking));

  for (let guestIndex = 0; guestIndex < guestCount; guestIndex += 1) {
    const technicianFromNote = (order.line_items ?? []).find((item) => Number(item.note?.match(/\bGuest\s+(\d+)\b/i)?.[1]) === guestIndex + 1)?.note?.match(/Technician:\s*([^·]+)/i)?.[1]?.trim();
    const record = {
      id: createHash("sha256").update(`${primaryBookingId}:${guestIndex}`).digest("hex"),
      userId: REPORT_USER_ID,
      bookingId: primaryBookingId,
      guestIndex,
      transactedAt,
      businessDate: torontoDate(transactedAt),
      guestName: guestNames[guestIndex] ?? `Guest ${guestIndex + 1}`,
      technician: technicianFromNote ?? "Unassigned",
      services: guestServices[guestIndex],
      serviceSubtotal: toAmount(subtotalShares[guestIndex] ?? 0),
      tipAmount: toAmount(tipShares[guestIndex] ?? 0),
      paymentMethod,
      cardBrand: payment.cardBrand ?? null,
      cardLast4: payment.cardLast4 ?? null,
      cardEntryMethod: payment.cardEntryMethod ?? null,
      squareOrderId: orderId,
      squareTipAmount: toAmount(tipShares[guestIndex] ?? 0),
      discountAmount: toAmount(discountShares[guestIndex] ?? 0),
      appointmentAt: null,
      source,
      updatedAt: new Date(),
    };
    await reportsDb.insert(serviceRevenueReports).values(record).onConflictDoUpdate({
      target: [serviceRevenueReports.userId, serviceRevenueReports.bookingId, serviceRevenueReports.guestIndex],
      set: {
        transactedAt: record.transactedAt,
        businessDate: record.businessDate,
        guestName: record.guestName,
        technician: record.technician,
        services: record.services,
        serviceSubtotal: record.serviceSubtotal,
        tipAmount: record.tipAmount,
        paymentMethod: record.paymentMethod,
        cardBrand: record.cardBrand,
        cardLast4: record.cardLast4,
        cardEntryMethod: record.cardEntryMethod,
        squareOrderId: record.squareOrderId,
        squareTipAmount: record.squareTipAmount,
        discountAmount: record.discountAmount,
        appointmentAt: record.appointmentAt,
        source: record.source,
        updatedAt: record.updatedAt,
      },
    });
  }
  return true;
}

/** Business date an order belongs to, for webhook events that only carry an order id. */
export async function orderBusinessDate(orderId: string): Promise<string | null> {
  const result = await squareRequest<{ order?: SquareOrder }>(`/orders/${encodeURIComponent(orderId)}`);
  const order = result.order;
  if (!order || order.state !== "COMPLETED") return null;
  return torontoDate(order.closed_at ?? order.updated_at ?? order.created_at ?? new Date());
}
