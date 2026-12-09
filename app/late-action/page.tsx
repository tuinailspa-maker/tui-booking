import type { Metadata } from "next";
import { Suspense } from "react";
import LateActionClient from "@/components/late-action-client";

export const metadata: Metadata = {
  title: "Appointment options | Tui Nail Spa",
  description: "Choose how to handle your late appointment at Tui Nail Spa.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function LateActionPage() {
  return (
    <Suspense fallback={<main className="min-h-screen bg-background px-5 py-10 text-foreground">Loading appointment options… / Chargement des options…</main>}>
      <LateActionClient />
    </Suspense>
  );
}
