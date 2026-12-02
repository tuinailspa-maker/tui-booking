"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { openAppUrl, printReturnUrl } from "@/lib/print-return";
import { billRequestPayload, calculateBill, centsToDollars, TIP_CHOICES, type BillInput, type TipChoice } from "@/data/billing";
import { selectedServiceDuration, selectedServicePrice, serviceById, serviceDisplayName, serviceDisplayNameWithAddOn, type ServiceAddOnKey } from "@/data/serviceTree";
import type { SquarePaymentSummary } from "@/data/squarePayment";
import type { Language } from "./copy";

type BackupBillProps = {
  language: Language;
  date: string;
  time: string;
  selections: string[][];
  serviceAddOns: Record<string, ServiceAddOnKey>[];
  priceOverrides?: Record<string, number>[];
  technicians?: string[];
  guestNames?: string[];
  mergeAction?: ReactNode;
  customerName?: string;
  customerPhone?: string;
  squareServiceReference?: string[];
  triggerLabel?: string;
  markCheckedOutLabel?: string;
  bookingId?: string;
  terminalEnabled?: boolean;
  allowPaymentLinkFallback?: boolean;
  manualDiscountAmount?: number;
  onMarkCheckedOut?: (checkout: { tipAmount: number; paymentMethod: "Card" | "Cash" }) => void | Promise<void>;
  onBillSelectionChange?: (selections: string[][], addOns: Record<string, ServiceAddOnKey>[]) => void;
  squarePayment?: SquarePaymentSummary | null;
  onSyncFromSquare?: () => Promise<void>;
};

function formatCents(cents: number) {
  return `$${centsToDollars(cents).toFixed(2)}`;
}

function subscribeToSquareOrders(callback: () => void) {
  window.addEventListener("tui-square-order-change", callback);
  return () => window.removeEventListener("tui-square-order-change", callback);
}

function readSquareOrder(bookingId?: string) {
  return bookingId ? window.sessionStorage.getItem(`tui-square-order:${bookingId}`) ?? "" : "";
}

const labels = {
  en: {
    title: "Tui Nail Spa",
    trigger: "Backup Bill",
    close: "Close",
    copy: "Copy Bill",
    copied: "Copied",
    print: "Print / PDF (Mac)",
    printStar: "Print Star mPOP (iPad)",
    technician: "Technician",
    markCheckedOut: "Mark checked out",
    guest: "GUEST",
    minutes: "min",
    subtotal: "Subtotal",
    discount: "Discount",
    tps: "GST / TPS (5%)",
    tvq: "QST / TVQ (9.975%)",
    beforeTip: "Total before tip",
    tip: "Tip",
    grandTotal: "Grand Total",
    tipChoices: { none: "No tips", "15": "15%", "20": "20%", "25": "25%", custom: "Custom" } as Record<TipChoice, string>,
    customLabel: "Custom tip amount",
    empty: "No services selected.",
    date: "Date",
    squareReference: "Square booking reference only",
    currencyLocale: "en-CA",
  },
  fr: {
    title: "Tui Nail Spa",
    trigger: "Facture de secours",
    close: "Fermer",
    copy: "Copier le reçu",
    copied: "Copié",
    print: "Imprimer / PDF (Mac)",
    printStar: "Imprimer Star mPOP (iPad)",
    technician: "Technicienne",
    markCheckedOut: "Marquer comme payé",
    guest: "CLIENT",
    minutes: "min",
    subtotal: "Sous-total",
    discount: "Remise",
    tps: "GST / TPS (5%)",
    tvq: "QST / TVQ (9.975%)",
    beforeTip: "Total avant pourboire",
    tip: "Pourboire",
    grandTotal: "Total",
    tipChoices: { none: "Sans pourboire", "15": "15%", "20": "20%", "25": "25%", custom: "Autre" } as Record<TipChoice, string>,
    customLabel: "Montant du pourboire",
    empty: "Aucun service sélectionné.",
    date: "Date",
    squareReference: "Référence du rendez-vous Square uniquement",
    currencyLocale: "fr-CA",
  },
};

const RECEIPT_GST = "GST/HST : 770848539RT0001";
const RECEIPT_QST = "PST/RST/QST : 4019625996TQ0001";
const RECEIPT_HEADER_TITLE = "Tui Nail Spa";
const RECEIPT_HEADER_LINES = [
  "100-1570 Saint timothée, Montréal, QC, H2L 3N9",
  "(438) 777-7043",
  "www.tuinailspa.ca",
  "GST/HST : 770848539RT0001",
  "PST/RST/QST : 4019625996TQ0001",
];
const RETURN_POLICY_FR = "AUCUN REMBOURSEMENT SUR TOUS LES SERVICES. AVISEZ-NOUS PENDANT LA PRESTATION OU SOUS 48 H.";
const RETURN_POLICY_EN = "NO REFUND ON ALL SERVICES. REPORT ANY DISSATISFACTION DURING SERVICE OR WITHIN 48 HOURS.";

function toCents(amount: number) {
  return Math.round(amount * 100) / 100;
}

function sanitizeCustomTip(raw: string) {
  const parsed = Number(raw.replace(",", "."));
  return Number.isFinite(parsed) && parsed > 0 ? toCents(parsed) : 0;
}

function parseOverridePrice(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = Number(raw.replace(",", "."));
  return Number.isFinite(parsed) && parsed >= 0 ? toCents(parsed) : null;
}

function formatReceiptTimestamp(date: string, time: string) {
  const dateMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(date.trim());
  const timeMatch = /^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i.exec(time.trim());
  if (!dateMatch || !timeMatch) return [date, time].filter(Boolean).join(" ");
  let hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  const meridiem = timeMatch[3]?.toUpperCase();
  if (minutes > 59 || hours > (meridiem ? 12 : 23) || (meridiem && hours === 0)) return [date, time].filter(Boolean).join(" ");
  if (meridiem) hours = (hours % 12) + (meridiem === "PM" ? 12 : 0);
  return `${dateMatch[1]}-${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function formatReceiptPaymentParts(isoTimestamp: string | undefined) {
  const parsed = isoTimestamp ? new Date(isoTimestamp) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return null;
  const timeZone = "America/Toronto";
  return {
    date: new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone }).format(parsed),
    time: new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone }).format(parsed),
  };
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

type StarReceiptData = {
  dateTime: string;
  paidDate?: string;
  paidTime?: string;
  orderCode: string;
  paymentInfo: string;
  customerName?: string;
  customerPhone?: string;
  guests: Array<{
    name?: string;
    technician: string;
    items: Array<{ name: string; duration: number; price: number; addOnName?: string; addOnPrice?: number }>;
  }>;
  subtotal: number;
  discount?: number;
  discountLabel?: string;
  tps: number;
  tvq: number;
  tip: number;
  grandTotal: number;
};

export function buildPrintableReceiptHtml(receiptData: StarReceiptData, lang: Language) {
  const copy = lang === "en"
    ? {
        date: "Date / Time",
        guest: "Guest",
        technician: "Technician",
        minutes: "min",
        subtotal: "Purchase Subtotal",
        discount: "Discount / Rabais",
        tps: "TPS (5%)",
        tvq: "TVQ (9.975%)",
        beforeTip: "Total before tip",
        tip: "Tip",
        total: "Total",
        hours: "Appointments daily · 8:00 AM–6:00 PM",
        thanks: "THANK YOU FOR VISITING!",
        thanksFr: "MERCI DE VOTRE VISITE !",
        policyEn: RETURN_POLICY_EN,
        policyFr: RETURN_POLICY_FR,
      }
    : {
        date: "Date / heure",
        guest: "Client",
        technician: "Technicienne",
        minutes: "min",
        subtotal: "Sous-total",
        discount: "Discount / Rabais",
        tps: "TPS (5%)",
        tvq: "TVQ (9,975%)",
        beforeTip: "Total avant pourboire",
        tip: "Pourboire",
        total: "Total",
        hours: "Rendez-vous tous les jours · 8 h–18 h",
        thanks: "MERCI DE VOTRE VISITE !",
        thanksFr: "THANK YOU FOR VISITING!",
        policyEn: RETURN_POLICY_EN,
        policyFr: RETURN_POLICY_FR,
      };

  const money = (amount: number) =>
    new Intl.NumberFormat(lang === "en" ? "en-CA" : "fr-CA", { style: "currency", currency: "CAD" }).format(amount);

  const guestRows = receiptData.guests
    .map(
      (guest, index) => `
      <section class="guest">
        <div class="guest-name">${escapeHtml(guest.name || `${copy.guest} ${index + 1}`)}</div>
        <div class="meta">${escapeHtml(copy.technician)}: ${escapeHtml(guest.technician || "—")}</div>
        ${guest.items
          .map(
            (item) => `
          <div class="item">
            <div class="item-left">
              <div class="item-title">${escapeHtml(item.name)}</div>
              ${
                item.addOnName
                  ? `<div class="item-addon">+ ${escapeHtml(item.addOnName)} (${money(item.addOnPrice ?? 0)})</div>`
                  : ""
              }
              <div class="item-meta">${item.duration} ${copy.minutes}</div>
            </div>
            <div class="item-price">${money(item.price)}</div>
          </div>`
          )
          .join("")}
      </section>`
    )
    .join("");

  const discountRow =
    receiptData.discount && receiptData.discount > 0
      ? `<div class="row"><span>${escapeHtml(receiptData.discountLabel || copy.discount)}</span><b>-${money(receiptData.discount)}</b></div>`
      : "";

  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=384,initial-scale=1">
  <title>Tui Nail Spa receipt</title>
  <style>
    @page {
      size: 58mm auto;
      margin: 0;
    }
    * {
      box-sizing: border-box;
      word-break: normal;
      overflow-wrap: break-word;
      color: #000000 !important;
      border-color: #000000 !important;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    html, body {
      width: 384px;
      max-width: 384px;
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #000000;
      -webkit-text-size-adjust: none;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
      font-size: 17px;
      font-weight: 800;
      line-height: 1.3;
    }
    .receipt {
      width: 384px;
      max-width: 384px;
      margin: 0;
      padding: 10px 10px 12px 6px;
    }
    .header-top {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
      text-align: left;
      padding-bottom: 6px;
      border-bottom: 1px dashed #000000;
    }
    .brand-block {
      flex: 1 1 auto;
      min-width: 0;
    }
    .brand-title {
      font-size: 24px;
      font-weight: 800;
      line-height: 1.2;
      color: #000000;
    }
    .order-code {
      margin-top: 2px;
      font-size: 16px;
      font-weight: 800;
      line-height: 1.25;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    .order-meta {
      flex: 0 0 auto;
      text-align: right;
      white-space: nowrap;
      font-size: 16px;
      font-weight: 800;
      line-height: 1.25;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    .addr {
      padding: 6px 0;
      border-bottom: 1px dashed #000000;
    }
    .addr small {
      display: block;
      font-size: 15px;
      font-weight: 700;
      line-height: 1.3;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    .guest {
      padding: 8px 0;
      border-bottom: 2px solid #000000;
    }
    .guest-name {
      font-size: 22px;
      font-weight: 800;
      line-height: 1.2;
      color: #000000;
    }
    .meta {
      margin-top: 2px;
      margin-bottom: 8px;
      font-size: 16px;
      font-weight: 800;
      color: #000000;
    }
    .item {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 10px;
      margin: 8px 0;
      padding-bottom: 6px;
      border-bottom: 1px dotted #000000;
    }
    .item:last-child {
      border-bottom: 0;
      padding-bottom: 0;
    }
    .item-left {
      flex: 1 1 auto;
      min-width: 0;
      word-break: normal;
      overflow-wrap: normal;
    }
    .item-title {
      font-size: 22px;
      font-weight: 800;
      line-height: 1.25;
      color: #000000;
    }
    .item-addon {
      margin-top: 2px;
      font-size: 18px;
      font-weight: 800;
      line-height: 1.25;
      color: #000000;
    }
    .item-meta {
      margin-top: 2px;
      font-size: 16px;
      font-weight: 700;
      line-height: 1.25;
      color: #000000;
    }
    .item-price {
      flex: 0 0 auto;
      white-space: nowrap;
      text-align: right;
      font-size: 22px;
      font-weight: 800;
      line-height: 1.25;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    .totals {
      padding-top: 8px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 12px;
      margin: 4px 0;
      font-size: 18px;
      font-weight: 800;
      color: #000000;
    }
    .row span {
      flex: 1 1 auto;
      min-width: 0;
      line-height: 1.25;
      word-break: normal;
      overflow-wrap: normal;
    }
    .row b {
      flex: 0 0 auto;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .grand {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 2px solid #000000;
      font-size: 24px;
      font-weight: 800;
    }
    .grand span, .grand b {
      font-size: 24px;
      font-weight: 800;
    }
    .meta-line {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px dashed #000000;
      font-size: 15px;
      font-weight: 700;
      line-height: 1.3;
      color: #000000;
    }
    .thanks {
      margin-top: 10px;
      text-align: center;
      font-size: 16px;
      font-weight: 800;
      line-height: 1.3;
      color: #000000;
    }
    .footer {
      padding-top: 8px;
      border-top: 1px dashed #000000;
      margin-top: 8px;
    }
    .policy {
      text-align: left;
      font-size: 14px;
      font-weight: 700;
      line-height: 1.3;
      color: #000000;
    }
  </style>
</head>
<body>
  <main id="star-mpop-receipt" class="receipt">
    <div class="header-top">
      <div class="brand-block">
        <div class="brand-title">${escapeHtml(RECEIPT_HEADER_TITLE)}</div>
        <div class="order-code">#${escapeHtml(receiptData.orderCode)}</div>
      </div>
      <div class="order-meta">${receiptData.paidDate && receiptData.paidTime ? `${escapeHtml(receiptData.paidDate)}<br>${escapeHtml(receiptData.paidTime)}` : escapeHtml(receiptData.dateTime)}</div>
    </div>
    <div class="addr">
      ${RECEIPT_HEADER_LINES.map((line) => `<small>${escapeHtml(line)}</small>`).join("")}
    </div>
    ${guestRows}
    <section class="totals">
      ${discountRow}
      <div class="row"><span>${escapeHtml(copy.subtotal)}</span><b>${money(receiptData.subtotal)}</b></div>
      <div class="row"><span>${escapeHtml(copy.tvq)}</span><b>${money(receiptData.tvq)}</b></div>
      <div class="row"><span>${escapeHtml(copy.tps)}</span><b>${money(receiptData.tps)}</b></div>
      <div class="row"><span>${escapeHtml(copy.tip)}</span><b>${money(receiptData.tip)}</b></div>
      <div class="row grand"><span>${escapeHtml(copy.total)}</span><b>${money(receiptData.grandTotal)}</b></div>
    </section>
    <div class="meta-line">${escapeHtml(receiptData.paymentInfo)}</div>
    <div class="thanks">NOUS APPRÉCIONS VOS AFFAIRES !<br>WE APPRECIATE YOUR BUSINESS !</div>
    <footer class="footer">
      <div class="policy">${copy.policyFr}<br><br>${copy.policyEn}</div>
    </footer>
  </main>
</body>
</html>`;
}

export function buildStarMpopReceiptHtml(receiptData: StarReceiptData, lang: Language) {
  return buildPrintableReceiptHtml(receiptData, lang);
}

export function buildLegacyStarMpopReceiptHtml(receiptData: StarReceiptData, lang: Language) {
  const copy = lang === "en"
    ? { dateTime: "Date / Time", guest: "Guest", technician: "Technician", minutes: "min", subtotal: "Subtotal", tps: "GST 5%", tvq: "QST 9.975%", tip: "Tip", total: "Grand Total", hours: "Appointments daily · 8:00 AM–6:00 PM", thanks: "Thank you for visiting!" }
    : { dateTime: "Date / heure", guest: "Client", technician: "Technicienne", minutes: "min", subtotal: "Sous-total", tps: "TPS 5%", tvq: "TVQ 9,975%", tip: "Pourboire", total: "Total", hours: "Rendez-vous tous les jours · 8 h–18 h", thanks: "Merci de votre visite !" };
  const money = (amount: number) => new Intl.NumberFormat(lang === "en" ? "en-CA" : "fr-CA", { style: "currency", currency: "CAD" }).format(amount);
  const guestsHtml = receiptData.guests.map((guest, index) => `<section class="guest"><div class="guest-title">${escapeHtml(guest.name || `${copy.guest} ${index + 1}`)}</div><div class="meta">${escapeHtml(copy.technician)}: ${escapeHtml(guest.technician || "—")}</div>${guest.items.map((item) => `<div class="item"><span>${escapeHtml(item.name)}${item.addOnName ? `<br><small>+ ${escapeHtml(item.addOnName)} +${money(item.addOnPrice ?? 0)}</small>` : ""}<br><small>${item.duration} ${copy.minutes}</small></span><strong>${money(item.price)}</strong></div>`).join("")}</section>`).join("");
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tui Nail Spa receipt</title><style>@page{size:58mm auto;margin:0}*{box-sizing:border-box}html,body{width:58mm;margin:0;padding:0;background:#fff;color:#000}body{font:10px/1.35 Arial,Helvetica,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}.receipt{width:58mm;padding:2.5mm 3mm}.brand{display:grid;grid-template-columns:1fr 2fr;align-items:center;gap:2mm;padding-bottom:2mm;border-bottom:1px solid #000}.logo{width:100%;height:auto}.store strong{display:block;font-size:13px;line-height:1.1}.store address,.store a{font:normal 8px/1.3 Arial,sans-serif;color:#000;text-decoration:none}.hours{padding:2mm 0;border-bottom:1px dashed #000;font-size:8px}.receipt-meta{padding:2mm 0}.row,.item{display:flex;justify-content:space-between;gap:2mm;margin:1.2mm 0}.row span,.item span{min-width:0;overflow-wrap:anywhere}.item{align-items:flex-start}.item strong,.row strong{white-space:nowrap}.guest{padding:1.5mm 0;border-top:1px dashed #000}.guest-title{font-weight:700}.meta,small{font-size:8px}.totals{padding-top:2mm;border-top:1px solid #000}.grand{margin-top:2mm;padding-top:2mm;border-top:1px solid #000;font-size:12px;font-weight:700}.tax-id{padding-top:2mm;border-top:1px dashed #000;font-size:8px}.thank{text-align:center;padding-top:2mm;font-weight:700}@media print{html,body{width:58mm}body{margin:0}}</style></head><body><main id="star-mpop-receipt" class="receipt"><div class="topline"><strong>Tui nail spa · ${escapeHtml(RECEIPT_QST)}</strong><span>#${escapeHtml(receiptData.orderCode)}<br>${escapeHtml(receiptData.dateTime)}</span></div><header class="brand"><svg class="logo" viewBox="0 0 100 100" role="img" aria-label="Tui Nail Spa"><circle cx="50" cy="50" r="46" fill="none" stroke="#000" stroke-width="3"/><text x="50" y="59" text-anchor="middle" font-family="Georgia,serif" font-size="42" font-weight="bold" fill="#000">Tui</text></svg><div class="store"><strong>Tui Nail Spa</strong><address>1570 Rue Saint-Timothée, Ste 100<br>Montréal, QC H2L 3N9<br><a href="tel:4387777043">438-777-7043</a></address></div></header><div class="hours">${escapeHtml(copy.hours)}</div><div class="receipt-meta">${receiptData.dateTime ? `<div class="row"><span>${copy.dateTime}</span><strong>${escapeHtml(receiptData.dateTime)}</strong></div>` : ""}${receiptData.customerName || receiptData.customerPhone ? `<div>${escapeHtml([receiptData.customerName, receiptData.customerPhone].filter(Boolean).join(" · "))}</div>` : ""}</div>${guestsHtml}<section class="totals"><div class="row"><span>${copy.subtotal}</span><strong>${money(receiptData.subtotal)}</strong></div><div class="row"><span>${copy.tps}</span><strong>${money(receiptData.tps)}</strong></div><div class="row"><span>${copy.tvq}</span><strong>${money(receiptData.tvq)}</strong></div><div class="row"><span>${copy.tip}</span><strong>${money(receiptData.tip)}</strong></div><div class="row grand"><span>${copy.total}</span><strong>${money(receiptData.grandTotal)}</strong></div></section><div class="tax-id">${escapeHtml(RECEIPT_GST)}<br>${escapeHtml(RECEIPT_QST)}<br>${escapeHtml(receiptData.paymentInfo)}</div><footer class="thank">${copy.thanks}</footer></main></body></html>`;
}

export function BackupBill({ language, date, time, selections, serviceAddOns, priceOverrides, technicians = [], guestNames = [], mergeAction, customerName, customerPhone, squareServiceReference = [], triggerLabel, markCheckedOutLabel, bookingId, terminalEnabled = false, allowPaymentLinkFallback = true, manualDiscountAmount = 0, onMarkCheckedOut, onBillSelectionChange, squarePayment, onSyncFromSquare }: BackupBillProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [squareSyncBusy, setSquareSyncBusy] = useState(false);
  const [squareSyncMessage, setSquareSyncMessage] = useState("");
  const titleId = useId();
  const [receiptLanguage, setReceiptLanguage] = useState<Language>(language);
  const [tipChoice, setTipChoice] = useState<TipChoice>(() => squarePayment && squarePayment.tipCents > 0 ? "custom" : "none");
  const [customTip, setCustomTip] = useState(() => squarePayment && squarePayment.tipCents > 0 ? (squarePayment.tipCents / 100).toFixed(2) : "");
  const squareTipKey = squarePayment ? `${squarePayment.orderId}:${squarePayment.tipCents}` : "";
  const [appliedSquareTipKey, setAppliedSquareTipKey] = useState(squareTipKey);
  if (squarePayment && squareTipKey !== appliedSquareTipKey) {
    setAppliedSquareTipKey(squareTipKey);
    setTipChoice(squarePayment.tipCents > 0 ? "custom" : "none");
    setCustomTip(squarePayment.tipCents > 0 ? (squarePayment.tipCents / 100).toFixed(2) : "");
  }
  const [customSubtotal, setCustomSubtotal] = useState("");
  const [itemPriceOverrides, setItemPriceOverrides] = useState<Record<string, string>>({});
  const [paymentMethod, setPaymentMethod] = useState<"Interac" | "Card" | "Cash">("Card");
  const [paymentAuth, setPaymentAuth] = useState("");
  const [paymentDateTime, setPaymentDateTime] = useState("");
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [posOrderBusy, setPosOrderBusy] = useState(false);
  const posOrderId = useSyncExternalStore(subscribeToSquareOrders, () => readSquareOrder(bookingId), () => "");
  const [posOrderStatus, setPosOrderStatus] = useState("");
  const [terminalStatus, setTerminalStatus] = useState("");
  const [terminalStatusMessage, setTerminalStatusMessage] = useState("");
  const [terminalPairingCode, setTerminalPairingCode] = useState("");
  const [paymentLinkFallback, setPaymentLinkFallback] = useState<{ idempotencyKey: string } | null>(null);
  const [openDrawer, setOpenDrawer] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");
  const [copied, setCopied] = useState(false);
  const [activeBillGuest, setActiveBillGuest] = useState(0);
  const [localSelections, setLocalSelections] = useState(() => selections.map((ids) => [...ids]));
  const [localServiceAddOns, setLocalServiceAddOns] = useState(() => serviceAddOns.map((items) => ({ ...items })));
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      setPaymentDateTime(new Date().toISOString());
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const billSelections = onBillSelectionChange ? selections : localSelections;
  const billServiceAddOns = onBillSelectionChange ? serviceAddOns : localServiceAddOns;
  const text = labels[receiptLanguage];
  const receiptDate = date;
  const receiptDateTime = [receiptDate, time].filter(Boolean).join(" ");
  const paymentTimestamp = formatReceiptPaymentParts(squarePayment?.paidAt ?? paymentDateTime);
  const printReceiptDateTime = formatReceiptTimestamp(receiptDate, time);
  const receiptCode = titleId.replace(/[^a-z0-9]/gi, "").slice(-4).toUpperCase();

  const money = (amount: number) =>
    new Intl.NumberFormat(text.currencyLocale, { style: "currency", currency: "CAD" }).format(amount);

  function overrideKey(guestIndex: number, serviceId: string) {
    return `${guestIndex}:${serviceId}`;
  }

  function itemEffectivePrice(guestIndex: number, serviceId: string, addOnKey?: ServiceAddOnKey) {
    const service = serviceById.get(serviceId);
    if (!service) return 0;
    const override = parseOverridePrice(itemPriceOverrides[overrideKey(guestIndex, serviceId)]);
    if (override !== null) return override;
    const drawerOverrideCents = priceOverrides?.[guestIndex]?.[serviceId];
    return typeof drawerOverrideCents === "number" ? drawerOverrideCents / 100 : selectedServicePrice(service, addOnKey);
  }

  function changeItemOverridePrice(guestIndex: number, serviceId: string, raw: string) {
    const sanitized = raw.replace(/[^0-9.,]/g, "");
    const key = overrideKey(guestIndex, serviceId);
    setItemPriceOverrides((prev) => {
      const next = { ...prev };
      if (sanitized === "") delete next[key];
      else next[key] = sanitized;
      return next;
    });
  }

  const currentSelections = billSelections[activeBillGuest] ?? [];
  const currentAddOns = billServiceAddOns[activeBillGuest] ?? {};
  const guests = billSelections.map((ids, guestIndex) => ids.flatMap((id) => {
    const service = serviceById.get(id);
    if (!service) return [];
    const addOnKey = billServiceAddOns[guestIndex]?.[id];
    const override = priceOverrides?.[guestIndex]?.[id];
    return [{ service, addOnKey, price: typeof override === "number" ? override / 100 : selectedServicePrice(service, addOnKey) }];
  }));

  const hasItemOverrides = guests.some((items, guestIndex) =>
    items.some(({ service }) => parseOverridePrice(itemPriceOverrides[overrideKey(guestIndex, service.id)]) !== null)
  );
  const itemsTotalCents = guests.reduce(
    (sum, items, guestIndex) =>
      sum + items.reduce((guestSum, { service, addOnKey }) => guestSum + Math.round(itemEffectivePrice(guestIndex, service.id, addOnKey) * 100), 0),
    0
  );
  const effectiveSubtotalOverrideCents = customSubtotal
    ? Math.round(sanitizeCustomTip(customSubtotal) * 100)
    : hasItemOverrides
      ? Math.max(0, itemsTotalCents - Math.round(manualDiscountAmount * 100))
      : null;

  const billInput: BillInput = {
    selections: billSelections,
    addOns: billServiceAddOns,
    priceOverrides,
    manualDiscountCents: Math.round(manualDiscountAmount * 100),
    subtotalOverrideCents: effectiveSubtotalOverrideCents,
    tipChoice,
    customTipCents: Math.round(sanitizeCustomTip(customTip) * 100),
  };
  const bill = calculateBill(billInput);
  const subtotal = centsToDollars(bill.subtotalCents);
  const discountAmount = centsToDollars(
    Math.round(manualDiscountAmount * 100) || (squarePayment?.discountCents ?? 0)
  );
  const tps = centsToDollars(bill.tpsCents);
  const tvq = centsToDollars(bill.tvqCents);
  const totalBeforeTip = centsToDollars(bill.totalBeforeTipCents);
  const tipAmount = centsToDollars(bill.tipCents);
  const grandTotal = centsToDollars(bill.grandTotalCents);

  function updateBillSelections(nextSelections: string[][], nextAddOns = billServiceAddOns) {
    if (onBillSelectionChange) {
      onBillSelectionChange(nextSelections, nextAddOns);
      return;
    }
    setLocalSelections(nextSelections);
    setLocalServiceAddOns(nextAddOns);
  }

  function toggleBillService(serviceId: string) {
    const nextSelections = billSelections.map((ids, guestIndex) => guestIndex !== activeBillGuest
      ? ids
      : ids.includes(serviceId) ? ids.filter((id) => id !== serviceId) : [...ids, serviceId]);
    const nextAddOns = billServiceAddOns.map((items, guestIndex) => {
      if (guestIndex !== activeBillGuest || nextSelections[guestIndex]?.includes(serviceId)) return items;
      const remaining = { ...items };
      delete remaining[serviceId];
      return remaining;
    });
    if (!nextSelections[activeBillGuest]?.includes(serviceId)) {
      changeItemOverridePrice(activeBillGuest, serviceId, "");
    }
    updateBillSelections(nextSelections, nextAddOns);
  }

  function changeBillAddOn(serviceId: string, value: ServiceAddOnKey | "") {
    const nextAddOns = billServiceAddOns.map((items, guestIndex) => {
      if (guestIndex !== activeBillGuest) return items;
      const next = { ...items };
      if (value) next[serviceId] = value;
      else delete next[serviceId];
      return next;
    });
    updateBillSelections(billSelections, nextAddOns);
  }

  async function syncFromSquare() {
    if (!onSyncFromSquare) return;
    setSquareSyncBusy(true);
    setSquareSyncMessage("");
    try {
      await onSyncFromSquare();
      setSquareSyncMessage("Synced with Square.");
    } catch (error) {
      setSquareSyncMessage(error instanceof Error ? error.message : "Could not sync from Square.");
    } finally {
      setSquareSyncBusy(false);
    }
  }

  function openBill() {
    setPaymentDateTime(new Date().toISOString());
    dialogRef.current?.showModal();
    if (onSyncFromSquare && !squareSyncBusy) void syncFromSquare();
  }

  function closeBill() {
    dialogRef.current?.close();
  }

  async function sendToSquareCheckout() {
    if (checkoutBusy || posOrderBusy) return;
    const popup = window.open("about:blank", "_blank");
    setCheckoutBusy(true);
    setCheckoutError("");
    try {
      const response = await fetch("/api/square/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...billCheckoutPayload(), bookingId, customerName, customerPhone, idempotencyKey: crypto.randomUUID() }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || typeof result?.url !== "string") throw new Error(result?.error || "Could not create a Square checkout link.");
      if (typeof result.orderId === "string") {
        window.sessionStorage.setItem(`tui-square-order:${bookingId}`, result.orderId);
        window.dispatchEvent(new Event("tui-square-order-change"));
      }
      if (popup) popup.location.href = result.url;
      else window.location.assign(result.url);
    } catch (error) {
      popup?.close();
      setCheckoutError(error instanceof Error ? error.message : "Could not create a Square checkout link.");
    } finally {
      setCheckoutBusy(false);
    }
  }

  function billCheckoutPayload() {
    return {
      ...billRequestPayload(billInput),
      technicians: technicians.slice(0, billSelections.length),
    };
  }

  async function sendToSquarePos(force = false) {
    if (!bookingId || (!force && posOrderId) || posOrderBusy || checkoutBusy) return;
    if (grandTotal <= 0) {
      setCheckoutError("The bill total must be greater than $0.00.");
      return;
    }
    setPosOrderBusy(true);
    setPosOrderStatus("");
    setCheckoutError("");
    try {
      const response = await fetch("/api/square/pos-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bookingId,
          customerName,
          customerPhone,
          ...billCheckoutPayload(),
          idempotencyKey: crypto.randomUUID(),
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const result: unknown = await response.json().catch(() => null);
      const payload = result && typeof result === "object" ? result as Record<string, unknown> : null;
      const squareOrder = payload?.order && typeof payload.order === "object" ? payload.order as Record<string, unknown> : null;
      const orderId = typeof squareOrder?.id === "string" ? squareOrder.id : typeof payload?.orderId === "string" ? payload.orderId : null;
      const orderLocationId = typeof squareOrder?.location_id === "string" ? squareOrder.location_id : typeof payload?.locationId === "string" ? payload.locationId : null;
      if (!response.ok || !orderId) {
        const message = typeof payload?.error === "string" ? payload.error : "Could not send this order to Square POS.";
        const details = Array.isArray(payload?.errors) ? payload.errors.flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const error = entry as Record<string, unknown>;
          return [[error.code, error.detail, error.field].filter((part) => typeof part === "string" && part).join(" · ")];
        }).filter(Boolean).join("; ") : "";
        throw new Error([message, details, typeof payload?.locationId === "string" ? `Location: ${payload.locationId}` : ""].filter(Boolean).join(" — "));
      }
      window.sessionStorage.setItem(`tui-square-order:${bookingId}`, orderId);
      window.dispatchEvent(new Event("tui-square-order-change"));
      setPosOrderStatus(`Square POS order created. Order: ${orderId} · Location: ${orderLocationId ?? "not returned"}`);
    } catch (error) {
      setCheckoutError(error instanceof Error ? error.message : "Could not send this order to Square POS.");
    } finally {
      setPosOrderBusy(false);
    }
  }

  async function postTerminal(body: Record<string, unknown>) {
    let response: Response;
    try {
      response = await fetch("/api/square/terminal-checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new Error(error instanceof DOMException && error.name === "TimeoutError" ? "Square did not respond within 30 seconds." : "Could not reach the server. Check the internet connection.");
    }
    const result = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const reason = typeof result.error === "string" ? result.error : `Square Terminal request failed (HTTP ${response.status}).`;
      throw Object.assign(new Error(reason), { pairingCode: typeof result.pairingCode === "string" ? result.pairingCode : "", fallbackAvailable: result.fallbackAvailable !== false });
    }
    return result;
  }

  async function openPaymentLinkFallback() {
    if (checkoutBusy || posOrderBusy || !paymentLinkFallback || !allowPaymentLinkFallback) return;
    const popup = window.open("about:blank", "_blank");
    setCheckoutBusy(true);
    setTerminalStatus("");
    try {
      const result = await postTerminal({ action: "payment-link", bookingId, customerName, customerPhone, ...billCheckoutPayload(), idempotencyKey: paymentLinkFallback.idempotencyKey });
      if (typeof result.url !== "string") throw new Error("Square did not return a payment link.");
      if (typeof result.orderId === "string") {
        window.sessionStorage.setItem(`tui-square-order:${bookingId}`, result.orderId);
        window.dispatchEvent(new Event("tui-square-order-change"));
      }
      if (popup) popup.location.href = result.url;
      else window.location.assign(result.url);
      setTerminalStatusMessage(`Square payment link opened for ${money(Number(result.amountCents) / 100)}. After the card is paid, choose "Mark checked out".`);
    } catch (error) {
      popup?.close();
      setCheckoutError(`Square payment link failed: ${error instanceof Error ? error.message : "unknown error"}`);
    } finally {
      setCheckoutBusy(false);
    }
  }

  async function sendToSquareTerminal() {
    if (!terminalEnabled || !bookingId || !onMarkCheckedOut || checkoutBusy || posOrderBusy) return;
    if (grandTotal <= 0) { setCheckoutError("The bill total must be greater than $0.00."); return; }
    setCheckoutBusy(true);
    setCheckoutError("");
    setPaymentLinkFallback(null);
    setTerminalPairingCode("");
    setTerminalStatus("CONNECTING");
    setTerminalStatusMessage(`Looking for a Square Terminal and sending ${money(grandTotal)}…`);
    const idempotencyKey = crypto.randomUUID();
    const offerFallback = () => { if (allowPaymentLinkFallback) setPaymentLinkFallback({ idempotencyKey: crypto.randomUUID() }); };
    const pause = () => new Promise((resolve) => window.setTimeout(resolve, 3_000));

    try {
      const result = await postTerminal({
        bookingId,
        customerName,
        customerPhone,
        ...billCheckoutPayload(),
        idempotencyKey,
      });

      if (typeof result.checkoutId !== "string" || !result.checkoutId.trim()) throw new Error("Square did not return a Terminal checkout ID. No checkout status was requested.");
      const checkoutId = result.checkoutId.trim();
      const orderId = typeof result.orderId === "string" ? result.orderId : "";
      setTerminalStatus(typeof result.status === "string" ? result.status : "PENDING");
      setTerminalStatusMessage(`Sent ${money(grandTotal)} to ${typeof result.deviceName === "string" ? result.deviceName : "Square Terminal"}. Waiting for the customer to tap, insert, or swipe their card…`);

      for (let attempt = 0; attempt < 100; attempt += 1) {
        const statusResult = await postTerminal({ action: "checkout-status", checkoutId });
        const status = typeof statusResult.status === "string" ? statusResult.status : "PENDING";
        setTerminalStatus(status);
        if (status === "COMPLETED") {
          if (orderId) {
            window.sessionStorage.setItem(`tui-square-order:${bookingId}`, orderId);
            window.dispatchEvent(new Event("tui-square-order-change"));
          }
          setPaymentMethod("Card");
          setPaymentDateTime(new Date().toISOString());
          setTerminalStatusMessage("Payment completed on Square Terminal. Checkout is saved.");
          try {
            await onMarkCheckedOut({ tipAmount, paymentMethod: "Card" });
          } catch (error) {
            setCheckoutError(`Payment completed, but checkout details could not be saved: ${error instanceof Error ? error.message : "try Mark checked out again."}`);
          }
          return;
        }
        if (status === "CANCELED") {
          const reason = typeof statusResult.cancelReason === "string" ? ` (${statusResult.cancelReason.replace(/_/g, " ").toLowerCase()})` : "";
          setTerminalStatus("");
          setTerminalStatusMessage("");
          setCheckoutError(`The Square Terminal checkout was canceled${reason}. Send the order again or use the Square payment link.`);
          offerFallback();
          return;
        }
        setTerminalStatusMessage(status === "IN_PROGRESS"
          ? "Square Terminal is processing the customer’s card…"
          : status === "CANCEL_REQUESTED"
            ? "Square Terminal is canceling the checkout…"
            : "Waiting for the customer to tap, insert, or swipe their card on Square Terminal…");
        await pause();
      }
      setTerminalStatus("");
      setTerminalStatusMessage("Square Terminal is still waiting. Check the device before starting another checkout.");
      offerFallback();
    } catch (error) {
      setCheckoutError(error instanceof Error ? error.message : "Could not send this order to Square Terminal.");
      setTerminalPairingCode(error instanceof Error && "pairingCode" in error && typeof error.pairingCode === "string" ? error.pairingCode : "");
      setTerminalStatusMessage("");
      setTerminalStatus("");
      if (!(error instanceof Error && "fallbackAvailable" in error && error.fallbackAvailable === false)) offerFallback();
    } finally {
      setCheckoutBusy(false);
    }
  }

  async function markCheckedOut() {
    if (!onMarkCheckedOut || checkoutBusy || posOrderBusy) return;
    setCheckoutBusy(true);
    setCheckoutError("");
    try {
      await onMarkCheckedOut({ tipAmount, paymentMethod: paymentMethod === "Cash" ? "Cash" : "Card" });
      closeBill();
    } catch (error) {
      setCheckoutError(error instanceof Error ? error.message : "Could not save this checkout.");
    } finally {
      setCheckoutBusy(false);
    }
  }

  function receiptGuestName(index: number) {
    const label = receiptLanguage === "en" ? "Guest" : "Client";
    const client = customerName?.trim();
    if (guestNames[index]?.trim()) return guestNames[index].trim();
    if (!client) return `${label} ${index + 1}`;
    if (index === 0) return client;
    return `${label} ${index + 1} · ${receiptLanguage === "en" ? "with" : "avec"} ${client}`;
  }

  const receiptPaymentLabel = (() => {
    if (squarePayment) {
      if (squarePayment.paymentMethod === "Cash") return "Cash / Comptant";
      const brand = squarePayment.cardBrand ? squarePayment.cardBrand.replaceAll("_", " ") : "";
      const last4 = squarePayment.cardLast4 ? `•••• ${squarePayment.cardLast4}` : "";
      return [brand, last4].filter(Boolean).join(" ") || "Card / Carte";
    }
    const detail = paymentAuth.trim();
    const base = paymentMethod === "Cash" ? "Cash / Comptant" : paymentMethod === "Interac" ? "Interac" : "Card / Carte";
    if (!detail) return base;
    return /^\d{4}$/.test(detail) ? `${base} •••• ${detail}` : `${base} · ${detail}`;
  })();

  const receiptData: StarReceiptData = {
    dateTime: paymentTimestamp ? `${paymentTimestamp.date} ${paymentTimestamp.time}` : formatReceiptTimestamp(receiptDate, time),
    paidDate: paymentTimestamp?.date,
    paidTime: paymentTimestamp?.time,
    orderCode: receiptCode,
    paymentInfo: receiptPaymentLabel,
    customerName,
    customerPhone,
    guests: guests.map((items, index) => ({
      name: receiptGuestName(index),
      technician: technicians[index] || "—",
      items: items.map(({ service, addOnKey }) => {
        const totalPrice = itemEffectivePrice(index, service.id, addOnKey);
        const addOnPrice = service.addOn && service.addOn.key === addOnKey ? Math.min(service.addOn.priceCad, totalPrice) : 0;
        return {
          name: serviceDisplayName(service, receiptLanguage),
          duration: selectedServiceDuration(service, addOnKey),
          price: totalPrice - addOnPrice,
          ...(addOnPrice > 0 && service.addOn ? { addOnName: receiptLanguage === "en" ? service.addOn.nameEn : service.addOn.nameFr, addOnPrice } : {}),
        };
      }),
    })),
    subtotal,
    discount: discountAmount,
    discountLabel: "Discount / Rabais",
    tps,
    tvq,
    tip: tipAmount,
    grandTotal,
  };

  function printInBrowser(event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    const receiptHtml = buildStarMpopReceiptHtml(receiptData, receiptLanguage);
    const printWindow = window.open("", "_blank", "width=440,height=760");
    if (!printWindow) {
      window.print();
      return;
    }
    printWindow.document.open();
    printWindow.document.write(receiptHtml.replace(
      "</body>",
      `<script>window.onload=function(){setTimeout(function(){window.focus();window.print();window.close();},200);};</script></body>`
    ));
    printWindow.document.close();
  }

  function print58mm(event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    const receiptHtml = buildStarMpopReceiptHtml(receiptData, receiptLanguage);
    const back = encodeURIComponent(printReturnUrl());
    const drawer = openDrawer ? "ahead" : "off";
    openAppUrl(`starpassprnt://v1/print/nopreview?size=2&drawer=${drawer}&html=${encodeURIComponent(receiptHtml)}&back=${back}`);
  }

  function closeOnBackdropClick(event: React.MouseEvent<HTMLDialogElement>) {
    if (event.target === dialogRef.current) closeBill();
  }

  async function copyBill() {
    const lines = [
      `${text.title} — Tui Nail Spa Montreal`,
      ...(receiptDateTime ? [`${text.date}: ${receiptDateTime}`] : []),
      ...guests.flatMap((items, index) => [
        receiptGuestName(index),
        ...items.map((item) => `  ${serviceDisplayNameWithAddOn(item.service, receiptLanguage, item.addOnKey)} (${selectedServiceDuration(item.service, item.addOnKey)} ${text.minutes}) — ${money(itemEffectivePrice(index, item.service.id, item.addOnKey))}`),
      ]),
      "",
      ...(discountAmount > 0 ? [`${text.discount}: -${money(discountAmount)}`] : []),
      `${text.subtotal}: ${money(subtotal)}`,
      `${text.tps}: ${money(tps)}`,
      `${text.tvq}: ${money(tvq)}`,
      `${text.beforeTip}: ${money(totalBeforeTip)}`,
      ...(customerName ? [`${customerName}${customerPhone ? ` · ${customerPhone}` : ""}`] : []),
      `${text.tip}: ${money(tipAmount)}`,
      `${text.grandTotal}: ${money(grandTotal)}`,
      "",
      "www.tuinailspa.ca | Instagram @tuinailspa | Facebook Tui Nail Spa",
      "NOUS APPRÉCIONS VOS AFFAIRES !",
      "WE APPRECIATE YOUR BUSINESS !",
      "",
      "Politique de retour / Return Policy:",
      RETURN_POLICY_FR,
      RETURN_POLICY_EN,
    ];
    await navigator.clipboard.writeText(lines.join("\n"));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <>
      <div className="backup-bill-actions"><button className="backup-bill-trigger" type="button" onClick={openBill}>{triggerLabel ?? text.trigger}</button>{mergeAction}</div>
      <dialog
        ref={dialogRef}
        className="backup-bill-dialog"
        aria-labelledby={titleId}
        onClick={closeOnBackdropClick}
        onClose={() => setCopied(false)}
      >
        <div className="bill-sheet">
          <header className="bill-header">
            <h2 id={titleId} className="sr-only">{text.title}</h2>
            <div className="bill-header-controls">
              <div className="receipt-language" role="group" aria-label={receiptLanguage === "en" ? "Receipt language" : "Langue du reçu"}>
                <button type="button" aria-pressed={receiptLanguage === "en"} onClick={() => setReceiptLanguage("en")}>EN</button>
                <span aria-hidden="true">|</span>
                <button type="button" aria-pressed={receiptLanguage === "fr"} onClick={() => setReceiptLanguage("fr")}>FR</button>
              </div>
              <button className="button button-back" type="button" onClick={copyBill}>{copied ? text.copied : text.copy}</button>
              <label className="bill-drawer-toggle"><input type="checkbox" checked={openDrawer} onChange={(event) => setOpenDrawer(event.target.checked)} />Open Drawer</label>
              <button className="button button-primary" type="button" onClick={print58mm}>{text.printStar}</button>
              <button className="button button-back" type="button" onClick={printInBrowser}>{text.print}</button>
              <button className="button button-primary" type="button" onClick={() => void (terminalEnabled ? sendToSquareTerminal() : sendToSquareCheckout())} disabled={checkoutBusy || posOrderBusy || (terminalEnabled && paymentMethod === "Cash") || terminalStatus === "COMPLETED"}>{checkoutBusy ? terminalStatus === "CONNECTING" ? "Connecting to Square Terminal…" : terminalStatus ? "Waiting on Square Terminal…" : "Working…" : terminalStatus === "COMPLETED" ? "Payment completed on Terminal" : terminalEnabled ? "Send Order to Square Terminal" : "Send Order to Square Checkout"}</button>
              <button className="button button-primary" type="button" onClick={() => void sendToSquarePos(Boolean(posOrderId))} disabled={!bookingId || checkoutBusy || posOrderBusy}>{posOrderBusy ? "Sending to Square POS…" : posOrderId ? "Create fresh Square POS order" : "Send to Square POS"}</button>
              {onSyncFromSquare && <button className="button button-back" type="button" onClick={() => void syncFromSquare()} disabled={squareSyncBusy}>{squareSyncBusy ? "Syncing…" : "Sync from Square"}</button>}
              <button className="bill-close" type="button" onClick={closeBill} aria-label={text.close}>×</button>
            </div>
          </header>
          {squareSyncMessage && <p className="bill-square-sync-status" role="status">{squareSyncMessage}</p>}

          {squarePayment && <section className="bill-square-paid" aria-label="Paid on Square">
            <div className="bill-square-paid-head">
              <strong>Paid on Square</strong>
              <span>{squarePayment.paymentMethod} · {new Intl.DateTimeFormat("en-CA", { dateStyle: "short", timeStyle: "short", timeZone: "America/Toronto" }).format(new Date(squarePayment.paidAt))}</span>
            </div>
            <dl>
              <div><dt>Subtotal</dt><dd>{formatCents(squarePayment.subtotalCents)}</dd></div>
              {squarePayment.discountCents > 0 && <div><dt>Discount</dt><dd>-{formatCents(squarePayment.discountCents)}</dd></div>}
              <div><dt>TPS 5%</dt><dd>{formatCents(squarePayment.tpsCents)}</dd></div>
              <div><dt>TVQ 9.975%</dt><dd>{formatCents(squarePayment.tvqCents)}</dd></div>
              {squarePayment.tipCents > 0 && <div><dt>Tip</dt><dd>{formatCents(squarePayment.tipCents)}</dd></div>}
              <div className="bill-square-paid-total"><dt>Total paid</dt><dd>{formatCents(squarePayment.totalCents)}</dd></div>
            </dl>
          </section>}

          {squareServiceReference.length > 0 && <aside className="bill-square-reference" aria-label={text.squareReference}>
            <strong>{text.squareReference}</strong>
            <ul>{squareServiceReference.map((service, index) => <li key={`${service}-${index}`}>{service}</li>)}</ul>
          </aside>}

          <section id="star-mpop-receipt" className="printable-receipt" aria-label={text.title}>
            <div className="print-receipt-topline"><b className="print-receipt-title">{RECEIPT_HEADER_TITLE}</b><span>{paymentTimestamp ? <>{paymentTimestamp.date}<br />{paymentTimestamp.time}</> : printReceiptDateTime}</span></div>
            <div className="print-receipt-address">{RECEIPT_HEADER_LINES.map((line) => <small key={line}>{line}</small>)}</div>
            {guests.map((items, index) => (
              <section key={index} className="print-receipt-guest">
                <strong>{receiptGuestName(index)}</strong>
                <div className="print-receipt-technician">{text.technician}: {technicians[index] || "—"}</div>
                {items.map((item) => (
                  <div className="print-receipt-row" key={item.service.id}>
                    <span>{serviceDisplayName(item.service, receiptLanguage)}{item.service.addOn && item.service.addOn.key === item.addOnKey && <small>{receiptLanguage === "en" ? item.service.addOn.nameEn : item.service.addOn.nameFr} +{money(item.service.addOn.priceCad)}</small>}<small>{selectedServiceDuration(item.service, item.addOnKey)} {text.minutes}</small></span>
                    <strong>{money(itemEffectivePrice(index, item.service.id, item.addOnKey))}</strong>
                  </div>
                ))}
              </section>
            ))}
            <section className="print-receipt-totals">
              {discountAmount > 0 && <div className="print-receipt-row"><span>Discount / Rabais</span><strong>-{money(discountAmount)}</strong></div>}
              <div className="print-receipt-row"><span>{text.subtotal}</span><strong>{money(subtotal)}</strong></div>
              <div className="print-receipt-row"><span>{text.tvq}</span><strong>{money(tvq)}</strong></div>
              <div className="print-receipt-row"><span>{text.tps}</span><strong>{money(tps)}</strong></div>
              <div className="print-receipt-row"><span>{text.tip}</span><strong>{money(tipAmount)}</strong></div>
              <div className="print-receipt-row print-receipt-grand"><strong>{text.grandTotal}</strong><strong>{money(grandTotal)}</strong></div>
            </section>
            <div className="print-receipt-payment">{receiptPaymentLabel}</div>
            <div className="print-receipt-thanks">NOUS APPRÉCIONS VOS AFFAIRES !<br />WE APPRECIATE YOUR BUSINESS !</div>
            <footer className="print-receipt-footer">
              <p>{RETURN_POLICY_FR}</p><p>{RETURN_POLICY_EN}</p>
            </footer>
          </section>

          <label className="bill-custom-subtotal">
            <span>{receiptLanguage === "en" ? "Purchase Subtotal · editable" : "Sous-total · modifiable"}</span>
            <span className="bill-custom-input"><span aria-hidden="true">$</span><input type="text" inputMode="decimal" value={customSubtotal} placeholder={subtotal.toFixed(2)} onChange={(event) => setCustomSubtotal(event.target.value.replace(/[^0-9.,]/g, ""))} /></span>
          </label>
          <div className="bill-tips">
            <p className="bill-tip-select-label">{receiptLanguage === "en" ? "Tip" : "Pourboire"} · {receiptLanguage === "en" ? "Based on" : "Calculé sur"} {money(subtotal)}</p>
            <div className="bill-tip-options" role="group" aria-label={receiptLanguage === "en" ? "Tip amount" : "Montant du pourboire"}>
              {TIP_CHOICES.map((choice) => <button key={choice} className={`bill-tip-option${tipChoice === choice ? " is-selected" : ""}`} type="button" aria-pressed={tipChoice === choice} onClick={() => setTipChoice(choice)}>{text.tipChoices[choice]}</button>)}
            </div>
            {tipChoice === "custom" && (
              <label className="bill-custom-tip">
                <span>{text.customLabel}</span>
                <span className="bill-custom-input">
                  <span aria-hidden="true">$</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={customTip}
                    placeholder="0.00"
                    onChange={(event) => setCustomTip(event.target.value.replace(/[^0-9.,]/g, ""))}
                  />
                </span>
              </label>
            )}
          </div>

          <div className="bill-payment-controls">
            <label className="bill-payment-method">{receiptLanguage === "en" ? "Payment method" : "Mode de paiement"}<select value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value as "Interac" | "Card" | "Cash")}><option value="Interac">Interac</option><option value="Card">{receiptLanguage === "en" ? "Card" : "Carte"}</option><option value="Cash">{receiptLanguage === "en" ? "Cash" : "Espèces"}</option></select></label>
            <label className="bill-payment-method">{receiptLanguage === "en" ? "Last 4 / Auth code" : "4 derniers chiffres / code d’autorisation"}<input value={paymentAuth} onChange={(event) => setPaymentAuth(event.target.value.slice(0, 40))} /></label>
          </div>
          {checkoutError && <p className="admin-form-error" role="alert">{terminalPairingCode && <strong>Terminal pairing code: {terminalPairingCode}<br /></strong>}{checkoutError}</p>}
{terminalEnabled && allowPaymentLinkFallback && paymentLinkFallback && <button className="button button-primary" type="button" onClick={() => void openPaymentLinkFallback()} disabled={checkoutBusy || posOrderBusy}>{checkoutBusy ? "Creating Square payment link…" : `Open Square Payment Link · ${money(grandTotal)}`}</button>}
              {posOrderStatus && <p className="bill-terminal-status" role="status">{posOrderStatus}</p>}
              {terminalStatusMessage && <p className="bill-terminal-status" role="status">{terminalStatusMessage}</p>}
              {onMarkCheckedOut && <button className="bill-mark-checked-out" type="button" onClick={() => void markCheckedOut()} disabled={checkoutBusy || posOrderBusy}>{checkoutBusy ? (receiptLanguage === "en" ? "Saving checkout…" : "Enregistrement…") : markCheckedOutLabel ?? text.markCheckedOut}</button>}
        </div>
      </dialog>
    </>
  );
}
