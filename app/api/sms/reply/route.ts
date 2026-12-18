import { createHash } from "node:crypto";
import {
  findSquareCustomerByPhone,
  normalizeNorthAmericanPhone,
  requireSquareLocation,
  squareRequest,
} from "@/lib/retell-nail";
import {
  buildBookingManageUrl,
  formatMontrealDateTime,
  getPublicBookingBaseUrl,
} from "@/lib/booking-sms";

type SquareBooking = {
  id: string;
  version?: number;
  status?: string;
  start_at?: string;
  location_id?: string;
  customer_id?: string;
  customer_note?: string;
  appointment_segments?: {
    duration_minutes?: number;
    service_variation_id?: string;
    team_member_id?: string;
    service_variation_version?: number;
  }[];
};

function twimlMessage(text: string) {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escaped}</Message></Response>`,
    {
      status: 200,
      headers: { "Content-Type": "text/xml; charset=utf-8" },
    },
  );
}

async function getLatestUpcomingBooking(
  customerId: string,
  locationId: string,
): Promise<SquareBooking | null> {
  const query = new URLSearchParams({
    location_id: locationId,
    customer_id: customerId,
    start_at_min: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
    limit: "20",
  });

  const res = await squareRequest<{ bookings?: SquareBooking[] }>(
    `/bookings?${query.toString()}`,
    { method: "GET" },
  );

  const now = Date.now();
  const upcoming = (res.bookings ?? [])
    .filter(
      (b) =>
        ["ACCEPTED", "PENDING"].includes(b.status ?? "") &&
        typeof b.start_at === "string" &&
        Date.parse(b.start_at) >= now - 15 * 60 * 1000,
    )
    .sort((a, b) => Date.parse(a.start_at!) - Date.parse(b.start_at!));

  return upcoming[0] ?? null;
}

export async function POST(request: Request) {
  try {
    const raw = await request.text();
    const params = new URLSearchParams(raw);
    const fromRaw = (params.get("From") ?? "").trim();
    const choiceRaw = (params.get("Body") ?? "").trim().toLowerCase();

    if (/^(stop|stopall|unsubscribe|quit|end|arret|arrêt)$/i.test(choiceRaw)) {
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
        { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8" } },
      );
    }

    const baseBookingUrl = getPublicBookingBaseUrl();
    const phone = normalizeNorthAmericanPhone(fromRaw);
    const locationId = requireSquareLocation();
    const customer = await findSquareCustomerByPhone(phone);

    if (!customer) {
      return twimlMessage(
        `Tui Nail & Spa : Aucun profil trouvé / Profile not found. Book at ${baseBookingUrl} or call +1 (438) 533-3868.`,
      );
    }

    const booking = await getLatestUpcomingBooking(customer.id, locationId);
    if (!booking) {
      return twimlMessage(
        `Tui Nail & Spa : Aucun rendez-vous actif / No active appointment found. Book at ${baseBookingUrl}`,
      );
    }

    const whenFr = booking.start_at
      ? formatMontrealDateTime(booking.start_at, "fr")
      : "";
    const whenEn = booking.start_at
      ? formatMontrealDateTime(booking.start_at, "en")
      : "";

    if (choiceRaw === "1" || /^(confirm|confirmer|yes|oui)\b/.test(choiceRaw)) {
      if (typeof booking.version === "number") {
        const updatedNote = [booking.customer_note, "[SMS CONFIRMED: 1]"]
          .filter(Boolean)
          .join(" ")
          .slice(0, 450);
        await squareRequest(`/bookings/${encodeURIComponent(booking.id)}`, {
          method: "PUT",
          body: JSON.stringify({
            idempotency_key: createHash("sha256")
              .update(`sms-confirm:${booking.id}:${booking.version}`)
              .digest("hex")
              .slice(0, 45),
            booking: {
              version: booking.version,
              location_id: booking.location_id ?? locationId,
              start_at: booking.start_at,
              customer_id: booking.customer_id ?? customer.id,
              appointment_segments: booking.appointment_segments,
              customer_note: updatedNote,
            },
          }),
        }).catch(() => null);
      }

      return twimlMessage(
        `Tui Nail & Spa : Rendez-vous confirmé (${whenFr}) ! / Appointment confirmed (${whenEn})! 1570 Rue Saint-Timothée.`,
      );
    }

    if (
      choiceRaw === "2" ||
      /^(modify|modifier|reschedule|change|changer)\b/.test(choiceRaw)
    ) {
      return twimlMessage(
        `Tui Nail & Spa — Choisissez votre nouvel horaire ici / Book your new appointment time here: ${baseBookingUrl}`,
      );
    }

    if (choiceRaw === "3" || /^(cancel|annuler)\b/.test(choiceRaw)) {
      const latest = await squareRequest<{ booking?: SquareBooking }>(
        `/bookings/${encodeURIComponent(booking.id)}`,
        { method: "GET" },
      );
      const version = latest.booking?.version ?? booking.version;
      if (typeof version !== "number") {
        return twimlMessage(
          "Tui Nail & Spa : Impossible d'annuler automatiquement / Could not verify booking version. Please call +1 (438) 533-3868.",
        );
      }

      await squareRequest(`/bookings/${encodeURIComponent(booking.id)}/cancel`, {
        method: "POST",
        body: JSON.stringify({
          idempotency_key: createHash("sha256")
            .update(`sms-cancel:${booking.id}:${version}`)
            .digest("hex")
            .slice(0, 45),
          booking_version: version,
        }),
      });

      return twimlMessage(
        `Tui Nail & Spa : Votre rendez-vous (${whenFr}) a été annulé. / Your appointment (${whenEn}) has been cancelled. Book again: https://book.tuinailspa.ca`,
      );
    }

    const manageUrl = buildBookingManageUrl(booking.id);
    return twimlMessage(
      `Tui Nail & Spa : Gérez votre RDV / Manage appointment: ${manageUrl} (1=Confirm, 2=Modify, 3=Cancel)`,
    );
  } catch (err) {
    console.error("[sms/reply] error:", err);
    return twimlMessage(
      "Tui Nail & Spa : Erreur temporaire / Temporary error. Please call +1 (438) 533-3868.",
    );
  }
}

export async function GET() {
  return Response.json({ ok: true, endpoint: "/api/sms/reply" });
}
