"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

type Lang = "en" | "fr";

type ManagedBooking = {
  id: string;
  status: string;
  isCancelled: boolean;
  isConfirmed: boolean;
  startAt: string | null;
  whenEn: string;
  whenFr: string;
  services: string[];
  technician: string | null;
  language: Lang;
  rebookUrl: string;
};

const COPY = {
  en: {
    subtitle: "1570 Rue Saint-Timothée, Montréal, QC",
    heading: "Manage Your Appointment",
    loading: "Loading your appointment...",
    service: "Service",
    dateTime: "Date & Time",
    technician: "Technician",
    statusLabel: "Status",
    statusBooked: "Booked",
    statusConfirmed: "Confirmed",
    statusCancelled: "Cancelled on Square",
    btn1: "1 · Confirm Appointment",
    btn1Done: "✓ Appointment Confirmed",
    btn2: "2 · Modify Appointment",
    btn2Sub: "Open book.tuinailspa.ca to choose a new time",
    btn3: "3 · Cancel Appointment",
    btn3ConfirmAsk: "Tap again to remove this appointment on Square",
    confirmedBanner: "Thank you! Your appointment is confirmed. See you soon!",
    cancelledBanner:
      "Your appointment has been directly removed from Square Appointments.",
    bookNewBtn: "Book a New Appointment on book.tuinailspa.ca",
    invalidLink:
      "This appointment link is invalid or expired. Please book at book.tuinailspa.ca or call +1 (438) 533-3868.",
  },
  fr: {
    subtitle: "1570 Rue Saint-Timothée, Montréal, QC",
    heading: "Gérer votre rendez-vous",
    loading: "Chargement de votre rendez-vous...",
    service: "Service",
    dateTime: "Date et heure",
    technician: "Technicien(ne)",
    statusLabel: "Statut",
    statusBooked: "Enregistré",
    statusConfirmed: "Confirmé",
    statusCancelled: "Annulé sur Square",
    btn1: "1 · Confirmer le rendez-vous",
    btn1Done: "✓ Rendez-vous confirmé",
    btn2: "2 · Modifier le rendez-vous",
    btn2Sub: "Ouvrir book.tuinailspa.ca pour choisir un nouvel horaire",
    btn3: "3 · Annuler le rendez-vous",
    btn3ConfirmAsk: "Touchez à nouveau pour supprimer ce rendez-vous sur Square",
    confirmedBanner:
      "Merci ! Votre rendez-vous est confirmé. Au plaisir de vous accueillir !",
    cancelledBanner:
      "Votre rendez-vous a été directement supprimé de Square Appointments.",
    bookNewBtn: "Prendre un nouveau rendez-vous sur book.tuinailspa.ca",
    invalidLink:
      "Ce lien est invalide ou expiré. Réservez sur book.tuinailspa.ca ou appelez le +1 (438) 533-3868.",
  },
} as const;

function ManageAppointmentContent() {
  const searchParams = useSearchParams();
  const token = searchParams.get("t") ?? "";

  const [lang, setLang] = useState<Lang>("en");
  const [booking, setBooking] = useState<ManagedBooking | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<"confirm" | "cancel" | null>(null);
  const [confirmCancelStep, setConfirmCancelStep] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<"confirmed" | "cancelled" | null>(null);

  useEffect(() => {
    if (!token) {
      setLoading(false);
      setErrorMsg("missing");
      return;
    }

    let active = true;
    fetch(`/api/booking/manage?t=${encodeURIComponent(token)}`, {
      cache: "no-store",
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          booking?: ManagedBooking;
          error?: string;
        };
        if (!active) return;
        if (!res.ok || !data.ok || !data.booking) {
          setErrorMsg(data.error || "invalid");
        } else {
          setBooking(data.booking);
          setLang(data.booking.language === "fr" ? "fr" : "en");
        }
      })
      .catch(() => {
        if (active) setErrorMsg("network");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token]);

  async function runAction(action: "confirm" | "cancel") {
    if (!token || busyAction) return;
    setBusyAction(action);
    setErrorMsg(null);

    try {
      const res = await fetch("/api/booking/manage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, action }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        booking?: ManagedBooking;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.booking) {
        setErrorMsg(data.error || "Request failed");
        return;
      }
      setBooking(data.booking);
      setConfirmCancelStep(false);
      setFeedback(action === "confirm" ? "confirmed" : "cancelled");
    } catch {
      setErrorMsg("Network error. Please try again.");
    } finally {
      setBusyAction(null);
    }
  }

  const t = COPY[lang];
  const rebookHref = booking?.rebookUrl || "https://book.tuinailspa.ca";

  return (
    <main className="min-h-screen bg-stone-50 px-4 py-8 flex items-center justify-center">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-lg border border-stone-200">
        <div className="flex items-start justify-between gap-3 border-b border-stone-100 pb-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-stone-500">
              Tui Nail &amp; Spa
            </p>
            <h1 className="text-xl font-bold text-stone-900 mt-0.5">
              {t.heading}
            </h1>
            <p className="text-xs text-stone-500 mt-0.5">{t.subtitle}</p>
          </div>

          <div className="inline-flex rounded-lg border border-stone-200 p-0.5 bg-stone-100 text-xs font-semibold">
            <button
              type="button"
              onClick={() => setLang("en")}
              className={`px-2.5 py-1 rounded-md transition ${
                lang === "en"
                  ? "bg-white text-stone-900 shadow-sm"
                  : "text-stone-600"
              }`}
            >
              EN
            </button>
            <button
              type="button"
              onClick={() => setLang("fr")}
              className={`px-2.5 py-1 rounded-md transition ${
                lang === "fr"
                  ? "bg-white text-stone-900 shadow-sm"
                  : "text-stone-600"
              }`}
            >
              FR
            </button>
          </div>
        </div>

        {loading ? (
          <p className="py-10 text-center text-sm text-stone-500">{t.loading}</p>
        ) : !booking ? (
          <div className="mt-5 space-y-4">
            <p className="rounded-xl bg-amber-50 border border-amber-200 p-4 text-sm text-amber-900">
              {t.invalidLink}
            </p>
            <a
              href="https://book.tuinailspa.ca"
              className="block w-full rounded-xl bg-stone-900 py-3.5 text-center text-sm font-semibold text-white"
            >
              {t.bookNewBtn}
            </a>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <div className="rounded-xl bg-stone-50 border border-stone-200 p-4 space-y-2.5 text-sm">
              <div className="flex justify-between gap-3">
                <span className="text-stone-500">{t.service}</span>
                <span className="font-semibold text-stone-900 text-right">
                  {booking.services.join(", ")}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-stone-500">{t.dateTime}</span>
                <span className="font-semibold text-stone-900 text-right">
                  {lang === "fr" ? booking.whenFr : booking.whenEn}
                </span>
              </div>
              {booking.technician && (
                <div className="flex justify-between gap-3">
                  <span className="text-stone-500">{t.technician}</span>
                  <span className="font-medium text-stone-800 text-right">
                    {booking.technician}
                  </span>
                </div>
              )}
              <div className="flex justify-between gap-3 pt-1 border-t border-stone-200">
                <span className="text-stone-500">{t.statusLabel}</span>
                <span
                  className={`font-semibold ${
                    booking.isCancelled
                      ? "text-red-600"
                      : booking.isConfirmed
                        ? "text-emerald-700"
                        : "text-stone-900"
                  }`}
                >
                  {booking.isCancelled
                    ? t.statusCancelled
                    : booking.isConfirmed
                      ? t.statusConfirmed
                      : t.statusBooked}
                </span>
              </div>
            </div>

            {feedback === "confirmed" && !booking.isCancelled && (
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3.5 text-sm font-medium text-emerald-900">
                {t.confirmedBanner}
              </div>
            )}

            {(feedback === "cancelled" || booking.isCancelled) && (
              <div className="rounded-xl bg-red-50 border border-red-200 p-3.5 text-sm font-medium text-red-900">
                {t.cancelledBanner}
              </div>
            )}

            {errorMsg && (
              <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-xs text-red-800">
                {errorMsg}
              </div>
            )}

            {!booking.isCancelled ? (
              <div className="space-y-3">
                <button
                  type="button"
                  disabled={busyAction !== null || booking.isConfirmed}
                  onClick={() => runAction("confirm")}
                  className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-600/80 py-3.5 px-4 text-sm font-semibold text-white shadow-sm transition"
                >
                  {booking.isConfirmed ? t.btn1Done : t.btn1}
                </button>

                <a
                  href={rebookHref}
                  className="block w-full rounded-xl bg-amber-500 hover:bg-amber-600 py-3 px-4 text-center text-white shadow-sm transition"
                >
                  <span className="block text-sm font-semibold">{t.btn2}</span>
                  <span className="block text-[11px] opacity-95 mt-0.5">
                    {t.btn2Sub}
                  </span>
                </a>

                {!confirmCancelStep ? (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmCancelStep(true)}
                    className="w-full rounded-xl border border-red-300 bg-red-50 hover:bg-red-100 py-3.5 px-4 text-sm font-semibold text-red-700 transition"
                  >
                    {t.btn3}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => runAction("cancel")}
                    className="w-full rounded-xl bg-red-600 hover:bg-red-700 py-3.5 px-4 text-sm font-semibold text-white shadow-sm transition"
                  >
                    {t.btn3ConfirmAsk}
                  </button>
                )}
              </div>
            ) : (
              <a
                href={rebookHref}
                className="block w-full rounded-xl bg-stone-900 hover:bg-stone-800 py-3.5 px-4 text-center text-sm font-semibold text-white shadow-sm transition"
              >
                {t.bookNewBtn}
              </a>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

export default function ManageAppointmentPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-stone-50 flex items-center justify-center p-6 text-sm text-stone-500">
          Loading...
        </main>
      }
    >
      <ManageAppointmentContent />
    </Suspense>
  );
}
