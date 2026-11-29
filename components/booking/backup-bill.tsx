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
        thanks: "Thank you for visiting!",
        thanksFr: "Merci de votre visite !",
        policyEn: "We have a NO REFUND policy for all salon services. Please tell us at the time of service or within 48 hours if you are not completely satisfied.",
        policyFr: "Nous avons une politique de NON-REMBOURSEMENT pour tous les services du salon. Merci de nous le faire savoir pendant votre prestation ou dans les 48 heures.",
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
        thanks: "Merci de votre visite !",
        thanksFr: "Thank you for visiting!",
        policyEn: "We have a NO REFUND policy for all salon services. Please let us know at the time of service or within 48 hours.",
        policyFr: "Nous avons une politique de NON-REMBOURSEMENT pour tous les services du salon. Avisez-nous pendant votre prestation ou dans les 48 heures.",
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
  <meta name="viewport" content="width=device-width,initial-scale=1">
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
      width: 48mm;
      max-width: 48mm;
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
      font-size: 13px;
      font-weight: 700;
      line-height: 1.28;
    }
    .receipt {
      width: 48mm;
      max-width: 48mm;
      margin: 0;
      padding: 1mm 1.5mm 2mm 1mm;
    }
    .header-top {
      text-align: center;
      padding-bottom: 1.5mm;
      border-bottom: 1px dashed #000000;
    }
    .brand-title {
      font-size: 18px;
      font-weight: 900;
      line-height: 1.2;
      color: #000000;
    }
    .order-meta {
      margin-top: 1mm;
      font-size: 12px;
      font-weight: 700;
      line-height: 1.25;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    .addr {
      padding: 1.5mm 0;
      border-bottom: 1px dashed #000000;
    }
    .addr small {
      display: block;
      font-size: 11px;
      font-weight: 700;
      line-height: 1.28;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    .guest {
      padding: 1.5mm 0;
      border-bottom: 2px solid #000000;
    }
    .guest-name {
      font-size: 17px;
      font-weight: 900;
      line-height: 1.2;
      color: #000000;
    }
    .meta {
      margin-top: 0.5mm;
      margin-bottom: 1.5mm;
      font-size: 12px;
      font-weight: 700;
      color: #000000;
    }
    .item {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 2mm;
      margin: 2mm 0;
      padding-bottom: 1.5mm;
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
      font-size: 16px;
      font-weight: 900;
      line-height: 1.2;
      color: #000000;
    }
    .item-addon {
      margin-top: 0.5mm;
      font-size: 13px;
      font-weight: 800;
      line-height: 1.2;
      color: #000000;
    }
    .item-meta {
      margin-top: 0.5mm;
      font-size: 12px;
      font-weight: 700;
      line-height: 1.2;
      color: #000000;
    }
    .item-price {
      flex: 0 0 auto;
      white-space: nowrap;
      text-align: right;
      font-size: 16px;
      font-weight: 900;
      line-height: 1.2;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    .totals {
      padding-top: 1.5mm;
    }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 3mm;
      margin: 1mm 0;
      font-size: 12px;
      font-weight: 700;
      color: #000000;
    }
    .row span {
      flex: 1 1 auto;
      min-width: 0;
      line-height: 1.2;
    }
    .row b {
      flex: 0 0 auto;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .grand {
      margin-top: 1.5mm;
      padding-top: 1.5mm;
      border-top: 1.5px solid #000000;
      font-size: 17px;
      font-weight: 900;
    }
    .grand span, .grand b {
      font-size: 17px;
      font-weight: 900;
    }
    .meta-line {
      margin-top: 1.5mm;
      padding-top: 1.5mm;
      border-top: 1px dashed #000000;
      font-size: 10px;
      font-weight: 700;
      line-height: 1.25;
      color: #000000;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .footer {
      padding-top: 1.5mm;
      border-top: 1px dashed #000000;
      margin-top: 1.5mm;
    }
    .policy {
      text-align: left;
      font-size: 10px;
      font-weight: 600;
      line-height: 1.25;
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
