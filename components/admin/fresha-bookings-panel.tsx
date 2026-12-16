"use client";

import useSWR from "swr";
import styles from "./fresha-bookings-panel.module.css";

type FreshaService = { name: string; durationMinutes: number | null; priceCents: number | null; currency: string | null };
type FreshaEvent = {
  eventType: "BOOKING_CREATED" | "BOOKING_RESCHEDULED" | "BOOKING_CANCELLED";
  status: string;
  bookingReference: string | null;
  technician: string | null;
  startAt: string | null;
  durationMinutes: number | null;
  customerName: string | null;
  customerPhone: string | null;
  customerEmail: string | null;
  services: FreshaService[];
  squareBookingId: string | null;
  squareCustomerSource: string | null;
  errorMessage: string | null;
  receivedAt: string;
  cancelledOnFresha: boolean;
  rescheduledOnFresha: boolean;
  };
type Payload = { events: FreshaEvent[]; role: "owner" | "staff" };

const TIME = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "2-digit", minute: "2-digit", hour12: false });
const EVENT_LABEL: Record<FreshaEvent["eventType"], string> = { BOOKING_CREATED: "New", BOOKING_RESCHEDULED: "Rescheduled", BOOKING_CANCELLED: "Cancelled" };

async function fetcher(url: string): Promise<Payload> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "Could not load Fresha bookings.");
  return response.json();
}

function money(cents: number | null, currency: string | null) {
  if (cents === null) return null;
  return new Intl.NumberFormat("en-CA", { style: "currency", currency: currency ?? "CAD" }).format(cents / 100);
}

function statusLabel(event: FreshaEvent) {
  if (event.cancelledOnFresha) return { text: "Cancelled on Fresha", tone: styles.muted };
  if (event.rescheduledOnFresha) return { text: "Moved to a new time", tone: styles.muted };
  if (event.status === "failed") return { text: "Sync failed", tone: styles.failed };
  if (event.status === "processing") return { text: "Syncing", tone: styles.pending };
  if (event.eventType === "BOOKING_CANCELLED") return { text: "Removed from Square", tone: styles.muted };
  return event.squareBookingId ? { text: "On Square", tone: styles.ok } : { text: "Slot already taken", tone: styles.pending };
}

export function FreshaBookingsPanel({ date }: { date: string }) {
  const { data, error, isLoading } = useSWR(`/api/admin/fresha-bookings?date=${date}`, fetcher, { refreshInterval: 60_000 });
  const events = data?.events ?? [];
  const activeCount = events.filter((event) => event.eventType !== "BOOKING_CANCELLED" && !event.cancelledOnFresha && !event.rescheduledOnFresha && event.status !== "failed").length;

  return (
    <section className={styles.panel} aria-labelledby="fresha-bookings-title">
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>Fresha · pay at front desk</p>
          <h3 id="fresha-bookings-title" className={styles.title}>Fresha bookings</h3>
        </div>
        <span className={styles.count}>{activeCount} active · {events.length} {events.length === 1 ? "event" : "events"}</span>
      </header>

      {isLoading && <p className={styles.note} role="status">Loading Fresha bookings…</p>}
      {error && <p className={styles.error} role="alert">{error.message}</p>}
      {!isLoading && !error && events.length === 0 && <p className={styles.note}>No Fresha emails for this day.</p>}

      {events.length > 0 && (
        <ul className={styles.list}>
          {events.map((event) => {
            const status = statusLabel(event);
            const total = event.services.reduce((sum, service) => sum + (service.priceCents ?? 0), 0);
            const hasPrices = event.services.some((service) => service.priceCents !== null);
            return (
              <li
                key={`${event.bookingReference ?? "email"}-${event.receivedAt}-${event.eventType}`}
                className={event.cancelledOnFresha || event.rescheduledOnFresha || event.eventType === "BOOKING_CANCELLED" ? `${styles.item} ${styles.cancelled}` : styles.item}
              >
                <div className={styles.when}>
                  <strong>{event.startAt ? TIME.format(new Date(event.startAt)) : "--:--"}</strong>
                  <span>{event.durationMinutes ? `${event.durationMinutes} min` : "—"}</span>
                </div>
                <div className={styles.body}>
                  <div className={styles.row}>
                    <span className={styles.customer}>
                      {event.customerName ?? "Client hidden by Fresha"}
                      {event.bookingReference?.match(/-G(\d{1,2})$/i) && ` (Guest ${event.bookingReference.match(/-G(\d{1,2})$/i)![1]})`}
                    </span>
                    <span className={styles.badges}>
                      {event.squareBookingId && event.eventType !== "BOOKING_CANCELLED" && !event.cancelledOnFresha && !event.rescheduledOnFresha && (
                        <span className={`${styles.badge} ${styles.blocked}`}>Fresha Blocked</span>
                      )}
                      <span className={`${styles.badge} ${status.tone}`}>{status.text}</span>
                    </span>
                  </div>
                  {event.startAt && event.durationMinutes ? (
                    <p className={styles.meta}>
                      {TIME.format(new Date(event.startAt))}–{TIME.format(new Date(Date.parse(event.startAt) + event.durationMinutes * 60_000))} · {event.durationMinutes} min
                    </p>
                  ) : null}
                  <p className={styles.meta}>
                    {EVENT_LABEL[event.eventType]} · {event.technician ?? "Unassigned"}
                    {event.bookingReference && <> · Ref <span className={styles.mono}>{event.bookingReference}</span></>}
                  </p>
                  {(event.customerPhone || event.customerEmail) && (
                    <p className={styles.meta}>{[event.customerPhone, event.customerEmail].filter(Boolean).join(" · ")}</p>
                  )}
                  {event.services.length > 0 && (
                    <ul className={styles.services} aria-label="Services">
                      {event.services.map((service, index) => (
                        <li key={`${service.name}-${index}`}>
                          <span>{service.name}{service.durationMinutes ? ` · ${service.durationMinutes} min` : ""}</span>
                          <span className={styles.mono}>{money(service.priceCents, service.currency) ?? "—"}</span>
                        </li>
                      ))}
                      {event.services.length > 1 && hasPrices && (
                        <li className={styles.total}><span>Total</span><span className={styles.mono}>{money(total, event.services[0].currency)}</span></li>
                      )}
                    </ul>
                  )}
                  {event.errorMessage && <p className={styles.error}>{event.errorMessage}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
