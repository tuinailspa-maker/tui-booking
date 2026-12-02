/** Exact amounts Square charged for a booking's checkout, in cents. Safe to import on the client. */
export type SquarePaymentSummary = {
  orderId: string;
  paidAt: string;
  paymentMethod: "Card" | "Cash";
  cardBrand?: string;
  cardLast4?: string;
  cardEntryMethod?: string;
  subtotalCents: number;
  discountCents: number;
  tpsCents: number;
  tvqCents: number;
  tipCents: number;
  totalCents: number;
};

function titleCase(value: string) {
  return value.toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

export function formatSquarePaymentLabel(payment: Pick<SquarePaymentSummary, "paymentMethod" | "cardBrand" | "cardLast4" | "cardEntryMethod">, language: "en" | "fr" = "en") {
  if (payment.paymentMethod === "Cash") return "Cash / Comptant";

  const brands: Record<string, string> = {
    AMERICAN_EXPRESS: "American Express",
    AMEX: "Amex",
    DINERS_CLUB: "Diners Club",
    JCB: "JCB",
    MASTERCARD: "Mastercard",
    UNIONPAY: "UnionPay",
    VISA: "Visa",
  };
  const entryMethods: Record<string, { en: string; fr: string }> = {
    CONTACTLESS: { en: "Contactless", fr: "Sans contact" },
    EMV: { en: "Chip", fr: "Puce" },
    SWIPED: { en: "Swipe", fr: "Passée" },
  };
  const brandKey = payment.cardBrand?.trim().toUpperCase();
  const brand = brandKey ? brands[brandKey] ?? titleCase(brandKey.replaceAll("_", " ")) : "";
  const last4 = /^\d{4}$/.test(payment.cardLast4 ?? "") ? `•••• ${payment.cardLast4}` : "";
  const entryMethod = payment.cardEntryMethod?.trim().toUpperCase();
  const entryLabel = entryMethod ? entryMethods[entryMethod]?.[language] ?? titleCase(entryMethod.replaceAll("_", " ")) : "";
  const details = [brand, last4].filter(Boolean).join(" ");
  const label = details || "Card / Carte";
  return entryLabel ? `${label} (${entryLabel})` : label;
}
