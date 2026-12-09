"use client";

import useSWR from "swr";
import { useState } from "react";
import { useSearchParams } from "next/navigation";

const fetcher = async (url: string) => {
  const response = await fetch(url, { cache: "no-store" });
  return response.json();
};

type Action = "push15" | "cancel" | "rebook";

export default function LateActionClient() {
  const searchParams = useSearchParams();
  const bookingId = searchParams.get("id") ?? searchParams.get("booking_id") ?? "";
  const token = searchParams.get("t") ?? searchParams.get("token") ?? "";
  const credentialsPresent = /^[A-Za-z0-9_-]{1,64}$/.test(bookingId) && token.length >= 32 && token.length <= 128;
  const query = new URLSearchParams({ id: bookingId, token });
  const { data, isLoading } = useSWR(credentialsPresent ? `/api/late-action?${query}` : null, fetcher, { revalidateOnFocus: false, shouldRetryOnError: false });
  const [pending, setPending] = useState<Action | null>(null);
  const [notice, setNotice] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [completed, setCompleted] = useState(false);

  async function choose(action: Action) {
    if (pending) return;
    setPending(action);
    setNotice("");
    try {
      const response = await fetch("/api/late-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: bookingId, token, action }),
      });
      const result = await response.json();
      if (!response.ok) {
        setNotice(result.error || "We could not update this appointment. / Impossible de modifier ce rendez-vous.");
        setUnavailable(result.code === "NEXT_SLOT_UNAVAILABLE");
        return;
      }
      if (result.redirectUrl) {
        setNotice("Your late appointment was cancelled. Choose a new time. / Votre rendez-vous en retard a été annulé. Choisissez une nouvelle heure.");
        window.setTimeout(() => window.location.assign(result.redirectUrl), 1000);
        return;
      }
      setNotice(action === "push15"
        ? "Appointment moved 15 minutes later. / Rendez-vous décalé de 15 minutes."
        : "Appointment cancelled. / Rendez-vous annulé.");
      setUnavailable(false);
      setCompleted(true);
    } catch {
      setNotice("Connection issue. Please try again. / Problème de connexion. Veuillez réessayer.");
    } finally {
      setPending(null);
    }
  }

  const loading = credentialsPresent && (isLoading || !data);
  const valid = credentialsPresent && data?.valid === true;

  return (
    <main className="min-h-screen bg-background px-5 py-10 text-foreground sm:py-16">
      <section className="mx-auto flex w-full max-w-xl flex-col gap-8">
        <header className="flex flex-col gap-2">
          <p className="font-mono text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">Tui Nail Spa · Montréal</p>
          <h1 className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">Appointment options</h1>
          <p className="text-base leading-relaxed text-muted-foreground">Choose what works best for your late appointment. / Choisissez l&apos;option qui vous convient pour votre rendez-vous en retard.</p>
        </header>

        {loading ? (
          <div className="rounded-xl border border-border bg-card p-6 text-sm leading-relaxed text-muted-foreground" role="status">Checking your appointment link… / Vérification du lien…</div>
        ) : !valid ? (
          <div className="rounded-xl border border-border bg-card p-6" role="alert">
            <h2 className="text-lg font-semibold">This link is no longer available.</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">Please contact Tui Nail Spa or book a new appointment. / Ce lien n&apos;est plus valide. Veuillez contacter Tui Nail Spa ou prendre un nouveau rendez-vous.</p>
            <a className="mt-5 inline-flex min-h-12 items-center justify-center rounded-lg bg-primary px-5 font-semibold text-primary-foreground" href="https://book.tuinailspa.ca">Book an appointment / Prendre rendez-vous</a>
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-3" aria-label="Appointment actions">
              <button type="button" disabled={Boolean(pending) || completed} onClick={() => choose("push15")} className="flex min-h-16 flex-col items-start justify-center rounded-xl border border-primary bg-primary px-5 py-3 text-left text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60">
                <span className="font-semibold">Move appointment +15 minutes</span>
                <span className="text-sm leading-relaxed opacity-90">Décaler le rendez-vous de 15 minutes</span>
              </button>
              <button type="button" disabled={Boolean(pending) || completed} onClick={() => choose("cancel")} className="flex min-h-16 flex-col items-start justify-center rounded-xl border border-border bg-card px-5 py-3 text-left transition-colors hover:bg-muted disabled:opacity-60">
                <span className="font-semibold">Cancel appointment</span>
                <span className="text-sm leading-relaxed text-muted-foreground">Annuler le rendez-vous</span>
              </button>
              <button type="button" disabled={Boolean(pending) || completed} onClick={() => choose("rebook")} className="flex min-h-16 flex-col items-start justify-center rounded-xl border border-border bg-card px-5 py-3 text-left transition-colors hover:bg-muted disabled:opacity-60">
                <span className="font-semibold">Book another time</span>
                <span className="text-sm leading-relaxed text-muted-foreground">Prendre un autre rendez-vous</span>
              </button>
            </div>
            {pending && <p className="text-sm text-muted-foreground" role="status">Updating your appointment… / Mise à jour du rendez-vous…</p>}
            {notice && (
              <div className="rounded-xl border border-border bg-card p-5 text-sm leading-relaxed" role="status" aria-live="polite">
                <p>{notice}</p>
                {unavailable && <a className="mt-4 inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-4 font-semibold text-primary-foreground" href="https://book.tuinailspa.ca">Book another time / Choisir un autre rendez-vous</a>}
              </div>
            )}
          </>
        )}
        <footer className="border-t border-border pt-5 text-sm leading-relaxed text-muted-foreground">
          <p>Need help? Contact Tui Nail Spa.</p>
          <p>Besoin d&apos;aide? Contactez Tui Nail Spa.</p>
        </footer>
      </section>
    </main>
  );
}
