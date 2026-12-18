import { createHash } from "node:crypto";
import {
  errorResponse,
  jsonError,
  matchTeamById,
  requireSquareLocation,
  RetellApiError,
  squareRequest,
} from "@/lib/retell-nail";
import {
  formatMontrealDateTime,
  getPublicBookingBaseUrl,
  verifyManageBookingToken,
} from "@/lib/booking-sms";

type SquareBookingSegment = {
  duration_minutes?: number;
  service_variation_id?: string;
  team_member_id?: string;
  service_variation_version?: number;
};

type SquareBookingDetail = {
  id: string;
  version?: number;
  status?: string;
  start_at?: string;
  location_id?: string;
  customer_id?: string;
  customer_note?: string;
  appointment_segments?: SquareBookingSegment[];
};

type SquareCatalogObject = {
  id?: string;
  item_variation_data?: { name?: string };
};

async function fetchServiceNames(variationIds: string[]): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(variationIds.filter(Boolean))];
  const map = new Map<string, string>();
  if (uniqueIds.length === 0) return map;

  const res = await squareRequest<{ objects?: SquareCatalogObject[] }>(
    "/catalog/batch-retrieve",
    {
      method: "POST",
      body: JSON.stringify({
        object_ids: uniqueIds,
        include_related_objects: false,
      }),
    },
  ).catch(() => ({ objects: [] as SquareCatalogObject[] }));

  for (const obj of res.objects ?? []) {
    if (obj.id && obj.item_variation_data?.name) {
      map.set(obj.id, obj.item_variation_data.name);
    }
  }
  return map;
}

async function getSquareBooking(bookingId: string): Promise<SquareBookingDetail> {
  const res = await squareRequest<{ booking?: SquareBookingDetail }>(
    `/bookings/${encodeURIComponent(bookingId)}`,
    { method: "GET" },
  );
  if (!res.booking?.id) {
    throw new RetellApiError("Appointment not found on Square.", 404);
  }
  return res.booking;
}

function serializeBooking(
  booking: SquareBookingDetail,
  serviceNames: Map<string, string>,
  defaultLang: "en" | "fr",
) {
  const segments = booking.appointment_segments ?? [];
  const services = segments.map((s) =>
    s.service_variation_id
      ? serviceNames.get(s.service_variation_id) ?? "Nail / Spa Service"
      : "Nail / Spa Service",
  );
  const firstTeamId = segments[0]?.team_member_id;
  const technician = firstTeamId ? matchTeamById(firstTeamId) : null;
  const isCancelled =
    booking.status === "CANCELLED_BY_CUSTOMER" ||
    booking.status === "CANCELLED_BY_SELLER";
  const isConfirmed =
    !isCancelled && /\[(SMS[- ])?CONFIRMED/i.test(booking.customer_note ?? "");

  return {
    id: booking.id,
    status: booking.status ?? "ACCEPTED",
    isCancelled,
    isConfirmed,
    startAt: booking.start_at ?? null,
    whenEn: booking.start_at ? formatMontrealDateTime(booking.start_at, "en") : "",
    whenFr: booking.start_at ? formatMontrealDateTime(booking.start_at, "fr") : "",
    services,
    technician,
    language: defaultLang,
    rebookUrl: getPublicBookingBaseUrl(),
  };
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const token = url.searchParams.get("t") ?? "";
    if (!token) return jsonError("Missing appointment token.", 400);

    const { bookingId, language } = verifyManageBookingToken(token);
    const booking = await getSquareBooking(bookingId);
    const variationIds = (booking.appointment_segments ?? [])
      .map((s) => s.service_variation_id ?? "")
      .filter(Boolean);
    const serviceNames = await fetchServiceNames(variationIds);

    return Response.json({
      ok: true,
      booking: serializeBooking(booking, serviceNames, language),
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      token?: unknown;
      action?: unknown;
    } | null;

    if (!body || typeof body.token !== "string" || typeof body.action !== "string") {
      return jsonError("token and action are required.", 400);
    }

    const { bookingId, language } = verifyManageBookingToken(body.token);
    const action = body.action;
    if (action !== "confirm" && action !== "cancel") {
      return jsonError("action must be confirm or cancel.", 400);
    }

    const booking = await getSquareBooking(bookingId);
    const locationId = requireSquareLocation();

    if (action === "confirm") {
      if (
        booking.status === "CANCELLED_BY_CUSTOMER" ||
        booking.status === "CANCELLED_BY_SELLER"
      ) {
        return jsonError("This appointment has already been cancelled.", 409);
      }

      let updated = booking;
      if (
        typeof booking.version === "number" &&
        !/\[(SMS[- ])?CONFIRMED/i.test(booking.customer_note ?? "")
      ) {
        const nextNote = `${(booking.customer_note ?? "").trim()} [CONFIRMED]`
          .trim()
          .slice(0, 480);
        const idempotencyKey = createHash("sha256")
          .update(`web-confirm:${booking.id}:${booking.version}`)
          .digest("hex")
          .slice(0, 45);

        const putRes = await squareRequest<{ booking?: SquareBookingDetail }>(
          `/bookings/${encodeURIComponent(booking.id)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              idempotency_key: idempotencyKey,
              booking: {
                version: booking.version,
                location_id: booking.location_id ?? locationId,
                start_at: booking.start_at,
                customer_id: booking.customer_id,
                appointment_segments: booking.appointment_segments,
                customer_note: nextNote,
              },
            }),
          },
        ).catch(() => ({ booking: { ...booking, customer_note: nextNote } }));

        updated = putRes.booking ?? { ...booking, customer_note: nextNote };
      }

      const serviceNames = await fetchServiceNames(
        (updated.appointment_segments ?? []).map((s) => s.service_variation_id ?? ""),
      );

      return Response.json({
        ok: true,
        action: "confirm",
        booking: serializeBooking(updated, serviceNames, language),
      });
    }

    if (
      booking.status === "CANCELLED_BY_CUSTOMER" ||
      booking.status === "CANCELLED_BY_SELLER"
    ) {
      const serviceNames = await fetchServiceNames(
        (booking.appointment_segments ?? []).map((s) => s.service_variation_id ?? ""),
      );
      return Response.json({
        ok: true,
        action: "cancel",
        alreadyCancelled: true,
        booking: serializeBooking(booking, serviceNames, language),
      });
    }

    if (typeof booking.version !== "number") {
      throw new RetellApiError("Could not read Square booking version to cancel.", 502);
    }

    const cancelKey = createHash("sha256")
      .update(`web-cancel:${booking.id}:${booking.version}`)
      .digest("hex")
      .slice(0, 45);

    const cancelRes = await squareRequest<{ booking?: SquareBookingDetail }>(
      `/bookings/${encodeURIComponent(booking.id)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({
          idempotency_key: cancelKey,
          booking_version: booking.version,
        }),
      },
    );

    const cancelledBooking = cancelRes.booking ?? {
      ...booking,
      status: "CANCELLED_BY_CUSTOMER",
    };
    const serviceNames = await fetchServiceNames(
      (cancelledBooking.appointment_segments ?? []).map(
        (s) => s.service_variation_id ?? "",
      ),
    );

    return Response.json({
      ok: true,
      action: "cancel",
      booking: serializeBooking(cancelledBooking, serviceNames, language),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
