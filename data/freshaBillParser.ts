export const FRESHA_BILL_TECHNICIANS = ["Nana", "Jenny", "Melika", "Option 1", "Option 2"] as const;
export type FreshaBillTechnician = (typeof FRESHA_BILL_TECHNICIANS)[number];
export type ParsedFreshaBill = { technician?: FreshaBillTechnician; revenue?: string; tip?: string; reference?: string };

function amountAfter(text: string, labels: RegExp) {
  const match = text.match(new RegExp(`(?:${labels.source})[^\\d$\\n]{0,20}\\$?\\s*(\\d{1,5}(?:[.,]\\d{1,2})?)`, "i"));
  return match ? match[1].replace(",", ".") : "";
}

/** Pulls technician, revenue (service subtotal, or total minus tip) and tip out of a pasted Fresha bill. */
export function parseFreshaBillText(text: string): ParsedFreshaBill {
  const technician = FRESHA_BILL_TECHNICIANS.find((name) => new RegExp(`\\b${name.replace(" ", "\\s*")}\\b`, "i").test(text));
  const tip = amountAfter(text, /\btips?\b|pourboire|gratuity/);
  const subtotal = amountAfter(text, /subtotal|sous-total/);
  const total = amountAfter(text, /\btotal\b(?:\s*paid)?|\bpaid\b|payé/);
  const revenue = subtotal || (total && tip ? Math.max(0, Number(total) - Number(tip)).toFixed(2) : total);
  const reference = text.match(/(?:ref(?:erence)?|sale|bill|invoice)\s*(?:#|no\.?|:)?\s*([A-Z0-9-]{4,20})/i)?.[1] ?? "";
  return { ...(technician ? { technician } : {}), ...(revenue ? { revenue } : {}), ...(tip ? { tip } : {}), ...(reference ? { reference } : {}) };
}
