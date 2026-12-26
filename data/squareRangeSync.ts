import { syncSquareDate } from "@/data/squareCheckoutSync";

export const MAX_SYNC_RANGE_DAYS = 31;

function* datesBetween(from: string, to: string) {
  const cursor = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${to}T12:00:00Z`);
  while (cursor <= end) {
    yield cursor.toISOString().slice(0, 10);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}

/**
 * Re-runs the Square reconciliation day by day. Each day is idempotent (upserts keyed by booking + guest),
 * so re-syncing a range only fills gaps and refreshes paid status and tips. One failing day does not stop the rest.
 */
export async function syncSquareDateRange(from: string, to: string, { attempts = 2 }: { attempts?: number } = {}) {
  const totals = { days: 0, appointments: 0, cardPayments: 0, matched: 0, walkIns: 0, failedDates: [] as string[], failures: [] as Array<{ date: string; message: string }> };
  for (const date of datesBetween(from, to)) {
    totals.days += 1;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const { stats } = await syncSquareDate(date);
        totals.appointments += stats.appointments;
        totals.cardPayments += stats.cardPayments;
        totals.matched += stats.matched;
        totals.walkIns += stats.walkIns;
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Square sync failed.";
        console.error(`[square-sync] ${date} attempt ${attempt} failed:`, message);
        if (attempt === attempts) {
          totals.failedDates.push(date);
          totals.failures.push({ date, message });
        } else {
          await new Promise((resolve) => setTimeout(resolve, 1_500));
        }
      }
    }
  }
  return totals;
}
