export function buildPrintableReceiptHtml(receiptData: StarReceiptData, lang: Language) {
  const copy = lang === "en"
    ? {
        date: "Date / Time",
        guest: "Guest",
        technician: "Technician",
        minutes: "min",
        subtotal: "Purchase Subtotal",
        tps: "TPS (5%)",
        tvq: "TVQ (9.975%)",
        beforeTip: "Total before tip",
        tip: "Tip",
        total: "Total",
        hours: "Appointments daily · 8:00 AM–6:00 PM",
        thanks: "THANK YOU FOR VISITING!",
        thanksFr: "MERCI DE VOTRE VISITE !",
        policyEn: "NO REFUND ON ALL SERVICES. REPORT ANY DISSATISFACTION DURING SERVICE OR WITHIN 48 HOURS.",
        policyFr: "AUCUN REMBOURSEMENT SUR TOUS LES SERVICES. AVISEZ-NOUS PENDANT LA PRESTATION OU SOUS 48 H.",
      }
    : {
        date: "Date / heure",
        guest: "Client",
        technician: "Technicienne",
        minutes: "min",
        subtotal: "Sous-total",
        tps: "TPS (5%)",
        tvq: "TVQ (9,975%)",
        beforeTip: "Total avant pourboire",
        tip: "Pourboire",
        total: "Total",
        hours: "Rendez-vous tous les jours · 8 h–18 h",
        thanks: "MERCI DE VOTRE VISITE !",
        thanksFr: "THANK YOU FOR VISITING!",
        policyEn: "NO REFUND ON ALL SERVICES. REPORT ANY DISSATISFACTION DURING SERVICE OR WITHIN 48 HOURS.",
        policyFr: "AUCUN REMBOURSEMENT SUR TOUS LES SERVICES. AVISEZ-NOUS PENDANT LA PRESTATION OU SOUS 48 H.",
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
      font-size: 16px;
      font-weight: 700;
      line-height: 1.3;
    }
    .receipt {
      width: 384px;
      max-width: 384px;
      margin: 0;
      padding: 6px 10px 12px 6px;
    }
    .header-top {
      text-align: center;
      padding-bottom: 6px;
      border-bottom: 1px dashed #000000;
    }
    .brand-title {
      font-size: 24px;
      font-weight: 900;
      line-height: 1.2;
      color: #000000;
    }
    .order-meta {
      margin-top: 4px;
      font-size: 15px;
      font-weight: 700;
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
      font-size: 14px;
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
      font-weight: 900;
      line-height: 1.2;
      color: #000000;
    }
    .meta {
      margin-top: 2px;
      margin-bottom: 8px;
      font-size: 15px;
      font-weight: 700;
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
    }
    .item-title {
      font-size: 21px;
      font-weight: 900;
      line-height: 1.25;
      color: #000000;
    }
    .item-addon {
      margin-top: 2px;
      font-size: 17px;
      font-weight: 800;
      line-height: 1.25;
      color: #000000;
    }
    .item-meta {
      margin-top: 2px;
      font-size: 15px;
      font-weight: 700;
      line-height: 1.25;
      color: #000000;
    }
    .item-price {
      flex: 0 0 auto;
      white-space: nowrap;
      text-align: right;
      font-size: 21px;
      font-weight: 900;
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
      font-size: 17px;
      font-weight: 700;
      color: #000000;
    }
    .row span {
      flex: 1 1 auto;
      min-width: 0;
      line-height: 1.25;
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
      font-size: 23px;
      font-weight: 900;
    }
    .grand span, .grand b {
      font-size: 23px;
      font-weight: 900;
    }
    .meta-line {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px dashed #000000;
      font-size: 14px;
      font-weight: 700;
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
      font-size: 13px;
      font-weight: 700;
      line-height: 1.3;
      color: #000000;
    }
  </style>
</head>
<body>
  <main id="star-mpop-receipt" class="receipt">
    <div class="header-top">
      <div class="brand-title">${escapeHtml(RECEIPT_HEADER_TITLE)}</div>
      <div class="order-meta">#${escapeHtml(receiptData.orderCode)} · ${escapeHtml(receiptData.dateTime)}</div>
    </div>
    <div class="addr">
      ${RECEIPT_HEADER_LINES.map((line) => `<small>${escapeHtml(line)}</small>`).join("")}
    </div>
    ${guestRows}
    <section class="totals">
      <div class="row"><span>${escapeHtml(copy.subtotal)}</span><b>${money(receiptData.subtotal)}</b></div>
      <div class="row"><span>${escapeHtml(copy.tvq)}</span><b>${money(receiptData.tvq)}</b></div>
      <div class="row"><span>${escapeHtml(copy.tps)}</span><b>${money(receiptData.tps)}</b></div>
      <div class="row"><span>${escapeHtml(copy.tip)}</span><b>${money(receiptData.tip)}</b></div>
      <div class="row grand"><span>${escapeHtml(copy.total)}</span><b>${money(receiptData.grandTotal)}</b></div>
    </section>
    <div class="meta-line">${escapeHtml(receiptData.paymentInfo)}</div>
    <footer class="footer">
      <div class="policy">${copy.policyFr}<br><br>${copy.policyEn}</div>
    </footer>
  </main>
</body>
</html>`;
}
