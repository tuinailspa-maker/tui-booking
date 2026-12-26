import { NextResponse } from "next/server";
import { torontoDate } from "@/data/squareCheckoutSync";
import { syncSquareDateRange } from "@/data/squareRangeSync";
import { bumpSquareSyncVersion } from "@/data/squareSync";

export const maxDuration = 300;

/** Safety net for missed or failed Square webhooks: re-syncs yesterday and today every hour. */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const today = torontoDate(new Date());
  const yesterday = torontoDate(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const result = await syncSquareDateRange(yesterday, today);
  if (result.matched > 0 || result.walkIns > 0) await bumpSquareSyncVersion("checkout.reconciled");
  return NextResponse.json({ from: yesterday, to: today, ...result });
}
