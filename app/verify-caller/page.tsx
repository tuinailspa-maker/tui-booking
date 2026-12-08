import type { Metadata } from "next";
import { Suspense } from "react";
import { CallerVerificationForm } from "@/components/booking/caller-verification-form";

export const metadata: Metadata = {
  title: "Confirm your details | Tui Nail Spa",
  description: "Securely confirm the name and phone number our voice assistant should use for your call.",
};

type SearchParams = Promise<{ call_id?: string | string[]; phone?: string | string[] }>;

export default function VerifyCallerPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<main className="flex min-h-screen items-center justify-center bg-background text-foreground font-sans">Loading verification form…</main>}>
      <CallerVerificationContent searchParams={searchParams} />
    </Suspense>
  );
}

async function CallerVerificationContent({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const callId = typeof params.call_id === "string" ? params.call_id : "";
  const phone = typeof params.phone === "string" ? params.phone : "";

  return <CallerVerificationForm callId={callId} initialPhone={phone} />;
}
