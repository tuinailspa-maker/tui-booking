import type { ReportServiceLine } from "@/data/reportServices";

export type SplittableReport = {
  id: string;
  technician: string;
  services: ReportServiceLine[];
  serviceSubtotal: string;
  tipAmount: string;
  squareTipAmount?: string | null;
  discountAmount?: string;
};

export type TechnicianSplitInfo = {
  /** Id of the stored guest record this share was split from. */
  splitOf: string;
  /** Technicians sharing the record, in allocation order. */
  splitWith: string[];
  /** This technician's service amount (A) and the record's service total (T) before tax, in dollars. */
  splitServiceAmount: string;
  splitServiceTotal: string;
};

const toCents = (value: string | number | null | undefined) => Math.round(Number(value ?? 0) * 100) || 0;
const toAmount = (cents: number) => (cents / 100).toFixed(2);

export function serviceLineCents(line: ReportServiceLine) {
  const modifiers = (line.modifiers ?? []).reduce((sum, modifier) => sum + (Number(modifier.amount) || 0), 0);
  return Math.max(0, Math.round(((Number(line.amount) || 0) + modifiers) * 100));
}

/**
 * Splits `totalCents` by weight. Every share but the last is rounded to the cent;
 * the last takes the remainder so the shares always add back up to the exact total.
 * With no usable weight (T = 0) the total is split equally.
 */
export function allocateCents(totalCents: number, weights: number[]) {
  if (weights.length === 0) return [];
  const weightTotal = weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
  let allocated = 0;
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return totalCents - allocated;
    const share = Math.round(totalCents * (weightTotal > 0 ? Math.max(0, weight) / weightTotal : 1 / weights.length));
    allocated += share;
    return share;
  });
}

/** Service lines grouped by technician; untagged lines belong to the record's technician, who is listed first. */
export function technicianGroups(record: Pick<SplittableReport, "technician" | "services">) {
  const groups = new Map<string, { technician: string; services: ReportServiceLine[]; serviceCents: number }>();
  const add = (technician: string) => {
    if (!groups.has(technician)) groups.set(technician, { technician, services: [], serviceCents: 0 });
    return groups.get(technician)!;
  };
  const owner = record.technician.trim() || "Unassigned";
  if ((record.services ?? []).some((line) => !line.technician?.trim() || line.technician.trim() === owner)) add(owner);
  for (const line of record.services ?? []) {
    const group = add(line.technician?.trim() || owner);
    group.services.push(line);
    group.serviceCents += serviceLineCents(line);
  }
  return [...groups.values()];
}

/**
 * Returns one row per technician who worked on this guest record, with the service subtotal,
 * discount and tip divided by each technician's share of the service amount:
 *   Tip_A = round(Tip_total × A / T, 2), and the last technician receives Tip_total − (other shares).
 * Records done by one technician are returned unchanged.
 */
export function splitReportByTechnician<T extends SplittableReport>(record: T): Array<T & Partial<TechnicianSplitInfo>> {
  const groups = technicianGroups(record);
  if (groups.length <= 1) return [record];
  const weights = groups.map((group) => group.serviceCents);
  const serviceTotalCents = weights.reduce((sum, weight) => sum + weight, 0);
  if (serviceTotalCents <= 0) {
    console.warn("[tip-split] Service total is $0; splitting equally. Check this record in /admin.", { recordId: record.id, technicians: groups.map((group) => group.technician) });
  }
  const subtotalShares = allocateCents(toCents(record.serviceSubtotal), weights);
  const tipShares = allocateCents(toCents(record.tipAmount), weights);
  const squareTipShares = record.squareTipAmount == null ? null : allocateCents(toCents(record.squareTipAmount), weights);
  const discountShares = allocateCents(toCents(record.discountAmount), weights);
  const splitWith = groups.map((group) => group.technician);
  return groups.map((group, index) => ({
    ...record,
    id: `${record.id}:split:${index}`,
    technician: group.technician,
    services: group.services,
    serviceSubtotal: toAmount(subtotalShares[index]),
    tipAmount: toAmount(tipShares[index]),
    ...(squareTipShares ? { squareTipAmount: toAmount(squareTipShares[index]) } : {}),
    ...(record.discountAmount !== undefined ? { discountAmount: toAmount(discountShares[index]) } : {}),
    splitOf: record.id,
    splitWith,
    splitServiceAmount: toAmount(group.serviceCents),
    splitServiceTotal: toAmount(serviceTotalCents),
  }));
}
