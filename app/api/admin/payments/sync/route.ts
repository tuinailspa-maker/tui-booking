import { NextResponse } from "next/server";
import { isVerifiedOwner } from "@/data/teamAccess";
import { syncSquareDateRange, MAX_SYNC_RANGE_DAYS } from "@/data/squareRangeSync";
import { bumpSquareSyncVersion } from "@/data/squareSync";

export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };
const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));

/** Pulls completed Square payments for one day or a date range (America/Toronto) and reconciles them into Neon. */
export async function POST(request: Request) {
  if (!await isVerifiedOwner(request)) return NextResponse.json({ error: "Only the owner can sync Square payments." }, { status: 403, headers: NO_STORE });
  const body = await request.json().catch(() => ({})) as { date?: unknown; from?: unknown; to?: unknown };
  const from = isDate(body.from) ? body.from : isDate(body.date) ? body.date : null;
  const to = isDate(body.to) ? body.to : from;
  if (!from || !to || from > to) return NextResponse.json({ error: "Choose a valid date range." }, { status: 400, headers: NO_STORE });
  const days = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1;
  if (days > MAX_SYNC_RANGE_DAYS) return NextResponse.json({ error: `Sync at most ${MAX_SYNC_RANGE_DAYS} days at a time.` }, { status: 400, headers: NO_STORE });

  const result = await syncSquareDateRange(from, to);
  if (result.matched > 0 || result.walkIns > 0) await bumpSquareSyncVersion("checkout.reconciled");
  if (result.failedDates.length === result.days) {
    return NextResponse.json({ error: result.failures[0]?.message ?? "Square payments could not be synced.", ...result }, { status: 502, headers: NO_STORE });
  }
  return NextResponse.json({ date: from, ...result }, { headers: NO_STORE });
}
