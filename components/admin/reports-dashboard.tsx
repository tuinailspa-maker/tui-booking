"use client";

import { useMemo, useState } from "react";
import useSWR from "swr";
import styles from "./reports-dashboard.module.css";
import { PaymentOverrideDialog, type PaymentOverrideTarget } from "./payment-override-dialog";

type ReportRecord = {
  id: string;
  bookingId: string;
  guestIndex: number;
  transactedAt: string;
  businessDate: string;
  guestName: string;
  technician: string;
  services: Array<{ name: string; amount: number; durationMinutes?: number; modifiers?: Array<{ name: string; amount: number; durationMinutes?: number }> }>;
  serviceSubtotal: string;
  tipAmount: string;
  paymentMethod: "Card" | "Cash";
  squareOrderId: string | null;
  squareTipAmount: string | null;
  source?: "fresha" | "direct";
};

type SourceFilter = "all" | "fresha" | "direct";
const isFresha = (record: ReportRecord) => record.source === "fresha";

function sourceTotals(rows: ReportRecord[]) {
  return {
    sales: rows.reduce((sum, record) => sum + Number(record.serviceSubtotal), 0),
    tips: rows.reduce((sum, record) => sum + Number(record.tipAmount), 0),
    bookings: new Set(rows.map((record) => record.bookingId)).size,
  };
}

type ReportsPayload = { records: ReportRecord[]; technicians?: string[]; webhookConfigured: boolean };
type Period = "today" | "week" | "biweekly" | "custom";
const TECHNICIANS = ["Jenny", "Melika", "Nana", "Helene"];
const OPTION_TECHNICIANS = ["Option 1", "Option 2"];
const EMPTY_REPORTS: ReportRecord[] = [];
const fetcher = async (url: string): Promise<ReportsPayload> => {
  const response = await fetch(url, { cache: "no-store" });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Could not load reports.");
  return data;
};

function montrealToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function shiftDate(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
function dateRange(period: Period, today: string, customFrom: string, customTo: string) {
  if (period === "custom") return { from: customFrom || today, to: customTo || today };
  if (period === "today") return { from: today, to: today };
  if (period === "biweekly") return { from: shiftDate(today, -13), to: today };
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
  const mondayOffset = weekday === 0 ? -6 : 1 - weekday;
  return { from: shiftDate(today, mondayOffset), to: shiftDate(today, mondayOffset + 6) };
}
function money(value: number) {
  return new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(value);
}
function serviceTax(subtotal: number, rate: number) {
  return Math.round(Math.round(subtotal * 100) * rate) / 100;
}
function describeServices(services: ReportRecord["services"]) {
  return services.map((service) => [
    `${service.name}${service.durationMinutes !== undefined ? ` (${service.durationMinutes} min)` : ""} ${money(Number(service.amount) || 0)}`,
    ...(service.modifiers ?? []).map((modifier) => `  - ${modifier.name}${modifier.durationMinutes !== undefined ? ` (${modifier.durationMinutes} min)` : ""} ${money(Number(modifier.amount) || 0)}`),
  ].join("\n")).join("\n");
}
function printOptionSlip(records: ReportRecord[], technician: string) {
  const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
  const sales = records.reduce((sum, record) => sum + Number(record.serviceSubtotal), 0);
  const tps = records.reduce((sum, record) => sum + serviceTax(Number(record.serviceSubtotal), 0.05), 0);
  const tvq = records.reduce((sum, record) => sum + serviceTax(Number(record.serviceSubtotal), 0.09975), 0);
  const tips = records.reduce((sum, record) => sum + Number(record.tipAmount), 0);
  const lines = records.map((record) => {
    const itemLines = record.services.flatMap((service) => [
      `<div class="service-line"><span>${escapeHtml(service.name)}${service.durationMinutes !== undefined ? ` · ${service.durationMinutes} min` : ""}</span><b>${money(Number(service.amount) || 0)}</b></div>`,
      ...(service.modifiers ?? []).map((modifier) => `<div class="service-modifier"><span>↳ ${escapeHtml(modifier.name)}${modifier.durationMinutes !== undefined ? ` · ${modifier.durationMinutes} min` : ""}</span><b>${money(Number(modifier.amount) || 0)}</b></div>`),
    ]).join("");
    const subtotal = Number(record.serviceSubtotal);
    return `<article><small>${escapeHtml(new Intl.DateTimeFormat("en-CA", { dateStyle: "short", timeStyle: "short", timeZone: "America/Toronto" }).format(new Date(record.transactedAt)))}</small><strong>${escapeHtml(record.guestName)}</strong><div class="items">${itemLines || `<div class="service-line"><span>Service</span><b>${money(subtotal)}</b></div>`}</div><div><span>Subtotal</span><b>${money(subtotal)}</b></div><div><span>TPS (5%)</span><b>${money(serviceTax(subtotal, 0.05))}</b></div><div><span>TVQ (9.975%)</span><b>${money(serviceTax(subtotal, 0.09975))}</b></div><div><span>Tip · ${escapeHtml(record.paymentMethod)}</span><b>${money(Number(record.tipAmount))}</b></div></article>`;
  }).join("");
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  if (!doc || !win) { frame.remove(); return; }
  doc.open();
  doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(technician)} report</title><style>@page{size:58mm auto;margin:0}*{box-sizing:border-box}html,body{width:58mm;margin:0;color:#000;background:#fff;font:12px/1.35 Arial,sans-serif}main{padding:4mm}header{border-bottom:1px dashed #000;padding-bottom:3mm;margin-bottom:3mm}h1{font-size:16px;margin:0 0 2mm}p{margin:0;font-size:11px}article{padding:2mm 0;border-bottom:1px dotted #555;break-inside:avoid}article>small,article>strong{display:block;overflow-wrap:anywhere}article>small{font-size:10px}article>strong{margin:1mm 0}article div,.total{display:flex;justify-content:space-between;gap:2mm;margin-top:1mm}.items{display:grid;gap:1mm;margin:2mm 0;padding:2mm 0;border-top:1px dotted #555;border-bottom:1px dotted #555}.service-line,.service-modifier{display:flex;justify-content:space-between;gap:2mm}.service-modifier{padding-left:3mm;font-size:10px}.totals{margin-top:3mm;padding-top:2mm;border-top:1px solid #000}.total.grand{margin-top:2mm;padding-top:2mm;border-top:2px solid #000;font-size:13px;font-weight:bold}.empty{padding:4mm 0}</style></head><body><main><header><h1>${escapeHtml(technician)}</h1><p>Service report · ${escapeHtml(montrealToday())}</p></header>${lines || '<p class="empty">No matching transactions.</p>'}<section class="totals"><div class="total"><span>Transactions</span><b>${records.length}</b></div><div class="total"><span>Subtotal</span><b>${money(sales)}</b></div><div class="total"><span>TPS (5%)</span><b>${money(tps)}</b></div><div class="total"><span>TVQ (9.975%)</span><b>${money(tvq)}</b></div><div class="total"><span>Tips</span><b>${money(tips)}</b></div><div class="total grand"><span>Subtotal + tax + tips</span><b>${money(sales + tps + tvq + tips)}</b></div></section></main></body></html>`);
  doc.close();
  const cleanup = () => setTimeout(() => frame.remove(), 500);
  win.addEventListener("afterprint", cleanup, { once: true });
  setTimeout(() => { win.focus(); win.print(); setTimeout(() => frame.isConnected && frame.remove(), 60_000); }, 150);
}

function exportCsv(records: ReportRecord[]) {
  const rows = [["Date (Montreal)", "Booking ID", "Guest", "Technician", "Services", "Pre-tax Service Sales (CAD)", "Tip (CAD)", "Payment Method", "Square Order ID"]];
  for (const record of records) rows.push([
    new Intl.DateTimeFormat("en-CA", { dateStyle: "short", timeStyle: "short", timeZone: "America/Toronto" }).format(new Date(record.transactedAt)),
    record.bookingId,
    record.guestName,
    record.technician,
    describeServices(record.services),
    Number(record.serviceSubtotal).toFixed(2),
    Number(record.tipAmount).toFixed(2),
    record.paymentMethod,
    record.squareOrderId ?? "",
  ]);
  const csv = rows.map((row) => row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `tui-revenue-${montrealToday()}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

export function ReportsDashboard() {
  const [period, setPeriod] = useState<Period>("today");
  const [customFrom, setCustomFrom] = useState(montrealToday);
  const [customTo, setCustomTo] = useState(montrealToday);
  const [technicianFilter, setTechnicianFilter] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [syncDate, setSyncDate] = useState(montrealToday);
  const [syncTo, setSyncTo] = useState(montrealToday);
  const [paymentSyncing, setPaymentSyncing] = useState(false);
  const [paymentTarget, setPaymentTarget] = useState<PaymentOverrideTarget | null>(null);
  const today = montrealToday();
  const range = dateRange(period, today, customFrom, customTo);
  const key = range.from && range.to && range.from <= range.to ? `/api/admin/reports?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}` : null;
  const reports = useSWR<ReportsPayload>(key, fetcher, { revalidateOnFocus: false });
  const records = reports.data?.records ?? EMPTY_REPORTS;
  const technicianNames = useMemo(() => Array.from(new Set([
    ...TECHNICIANS,
    ...(reports.data?.technicians ?? []),
    ...records.map((record) => record.technician),
  ])).filter((name) => name && name !== "Unassigned" && !OPTION_TECHNICIANS.includes(name)).sort((left, right) => left.localeCompare(right)), [records, reports.data?.technicians]);
  const presentOptionTechnicians = OPTION_TECHNICIANS.filter((name) => records.some((record) => record.technician === name));
  const unassigned = records.filter((record) => record.technician === "Unassigned");
  const technicianRows = [...technicianNames.map((name) => ({ name, records: records.filter((record) => record.technician === name) })), ...presentOptionTechnicians.map((name) => ({ name, records: records.filter((record) => record.technician === name) })), { name: "Unassigned", records: unassigned }, { name: "Total", records }];
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const sourceRows = useMemo(() => [
    { id: "all" as const, label: "All sources", ...sourceTotals(records) },
    { id: "fresha" as const, label: "Fresha Marketplace", ...sourceTotals(records.filter(isFresha)) },
    { id: "direct" as const, label: "Direct / Walk-in", ...sourceTotals(records.filter((record) => !isFresha(record))) },
  ], [records]);
  const visibleRecords = useMemo(() => records.filter((record) => (!technicianFilter || (technicianFilter === "Unassigned" ? record.technician === "Unassigned" : technicianFilter === "Total" || record.technician === technicianFilter))
    && (sourceFilter === "all" || (sourceFilter === "fresha") === isFresha(record))), [records, technicianFilter, sourceFilter]);

  async function syncPayments() {
    setPaymentSyncing(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/payments/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: syncDate, to: syncTo < syncDate ? syncDate : syncTo }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Could not sync Square payments.");
      const failed = Array.isArray(result.failedDates) && result.failedDates.length > 0 ? ` · Failed days: ${result.failedDates.join(", ")} (try again)` : "";
      setNotice(`Square payments for ${result.days} day(s): ${result.cardPayments} card payments found · ${result.matched} bookings marked paid · ${result.walkIns} walk-in records created${failed}.`);
      await reports.mutate();
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : "Could not sync Square payments.");
    } finally {
      setPaymentSyncing(false);
    }
  }

  async function syncTips() {
    setSyncing(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/reports/sync-tips", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(range) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not sync Square tips.");
      setNotice(`Square tip sync complete: ${result.syncedRecords} guest records updated across ${result.syncedOrders} orders.`);
      await reports.mutate();
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : "Could not sync Square tips.");
    } finally {
      setSyncing(false);
    }
  }

  return <section className={`reports-panel ${styles.root}`} aria-labelledby="reports-title">
    <div className="reports-heading"><div><span className="admin-eyebrow">REVENUE & PAYROLL</span><h2 id="reports-title">Service reports</h2><p>Checkout totals, tips, and technician turns · all dates in Montréal time</p></div><div className="reports-actions"><button type="button" className="admin-secondary-button" onClick={() => void syncTips()} disabled={syncing || !records.some((record) => record.squareOrderId)}>{syncing ? "Syncing tips…" : "Sync Tips from Square"}</button><button type="button" className="admin-secondary-button" onClick={() => printOptionSlip(visibleRecords, technicianFilter ?? "")} disabled={!OPTION_TECHNICIANS.includes(technicianFilter ?? "") || visibleRecords.length === 0}>Print 58mm Option slip</button><button type="button" className="admin-primary-button" onClick={() => exportCsv(visibleRecords)} disabled={visibleRecords.length === 0}>Export CSV</button></div></div>
    <form className={styles.paymentSync} onSubmit={(event) => { event.preventDefault(); void syncPayments(); }}>
      <div><strong>Pull missing Square card payments</strong><span>Matches card sales from Square POS / Appointments to bookings for a date range of up to 31 days (Montréal time). Safe to re-run: existing records are updated, never duplicated. Unmatched sales become walk-in records.</span></div>
      <label>From<input type="date" value={syncDate} max={today} required onChange={(event) => { setSyncDate(event.target.value); if (syncTo < event.target.value) setSyncTo(event.target.value); }} /></label>
      <label>To<input type="date" value={syncTo} min={syncDate} max={today} required onChange={(event) => setSyncTo(event.target.value)} /></label>
      <button type="submit" className="admin-primary-button" disabled={paymentSyncing || !syncDate}>{paymentSyncing ? "Syncing payments…" : "Sync Square Payments"}</button>
    </form>
    <div className="reports-filters" role="group" aria-label="Report date range">
      {[{ id: "today", label: "Today" }, { id: "week", label: "This Week" }, { id: "biweekly", label: "Bi-Weekly · 14 days" }, { id: "custom", label: "Custom range" }].map((option) => <button key={option.id} type="button" className={period === option.id ? "is-active" : ""} aria-pressed={period === option.id} onClick={() => setPeriod(option.id as Period)}>{option.label}</button>)}
      {period === "custom" && <div className="reports-custom-range"><label>From<input type="date" value={customFrom} onChange={(event) => setCustomFrom(event.target.value)} /></label><label>To<input type="date" value={customTo} onChange={(event) => setCustomTo(event.target.value)} /></label></div>}
      <span className="reports-range-label">{range.from} — {range.to}</span>
    </div>
    {reports.data && !reports.data.webhookConfigured && <div className="reports-setup-banner" role="status"><strong>Google Sheets delivery is not configured.</strong><span>Checkouts are still stored safely in Neon and appear here. Add <code>GOOGLE_SHEETS_REPORTS_WEBHOOK_URL</code> in project Vars to also send them to your Apps Script web app.</span></div>}
    {error && <div className="admin-alert" role="alert"><strong>Report action failed.</strong><span>{error}</span></div>}
    {notice && <p className="reports-notice" role="status">{notice}</p>}
    {reports.error && <div className="admin-alert" role="alert"><strong>Reports could not be loaded.</strong><span>{reports.error.message}</span><button type="button" onClick={() => void reports.mutate()}>Try again</button></div>}
    <div className="reports-cards" aria-label="Technician revenue summary">
      {technicianRows.map(({ name, records: rowRecords }) => {
        const sales = rowRecords.reduce((sum, record) => sum + Number(record.serviceSubtotal), 0);
        const cardTips = rowRecords.filter((record) => record.paymentMethod === "Card").reduce((sum, record) => sum + Number(record.tipAmount), 0);
        const cashTips = rowRecords.filter((record) => record.paymentMethod === "Cash").reduce((sum, record) => sum + Number(record.tipAmount), 0);
        const guests = rowRecords.length;
        const selected = technicianFilter === name || (!technicianFilter && name === "Total");
        return <button key={name} type="button" className={`reports-card${selected ? " is-selected" : ""}`} onClick={() => setTechnicianFilter((current) => current === name ? null : name)} aria-pressed={selected}>
          <span className="reports-card-name">{name}</span><strong className="reports-card-sales">{money(sales)}</strong><small>Pre-tax service sales</small>
          <span className="reports-card-tips"><span>Card tips <b>{money(cardTips)}</b></span><span>Cash tips <b>{money(cashTips)}</b></span><span>Total tips <b>{money(cardTips + cashTips)}</b></span></span>
          <span className="reports-card-stats"><span>{guests} {guests === 1 ? "guest" : "guests"}</span><span>{(sales / 15).toFixed(1)} estimated turns</span></span>
        </button>;
      })}
    </div>
    <div className={styles.sourceSummary} role="group" aria-label="Revenue by booking source · filters the transactions list">
      {sourceRows.map((row) => <button key={row.id} type="button" className={styles.sourceTile} aria-pressed={sourceFilter === row.id} onClick={() => setSourceFilter(row.id)}>
        <span>{row.label}</span>
        <strong>{money(row.sales + row.tips)}</strong>
        <small>{money(row.sales)} sales · {money(row.tips)} tips · {row.bookings} {row.bookings === 1 ? "booking" : "bookings"}</small>
      </button>)}
    </div>
    <div className="reports-table-heading"><div><h3>{technicianFilter ? `${technicianFilter} transactions` : "All transactions"}{sourceFilter !== "all" && ` · ${sourceFilter === "fresha" ? "Fresha" : "Direct / Walk-in"}`}</h3><span>{visibleRecords.length} guest {visibleRecords.length === 1 ? "record" : "records"}</span></div><button type="button" className="reports-clear-filter" onClick={() => setTechnicianFilter(null)} disabled={!technicianFilter}>Clear technician filter</button></div>
    <div className="reports-table-wrap"><table className="reports-table"><thead><tr><th>Date / time</th><th>Guest</th><th>Source</th><th>Technician</th><th>Services</th><th>Service sales</th><th>Tip</th><th>Payment</th><th>Square order</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
      {visibleRecords.map((record) => <tr key={record.id}><td>{new Intl.DateTimeFormat("en-CA", { dateStyle: "short", timeStyle: "short", timeZone: "America/Toronto" }).format(new Date(record.transactedAt))}</td><td>{record.guestName}<small>{record.bookingId}</small></td><td><span className={`admin-source-badge ${isFresha(record) ? "is-fresha" : "is-direct"}`}>{isFresha(record) ? "Fresha" : "Direct / Salon"}</span></td><td>{record.technician}</td><td><div className={styles.serviceLines}>{record.services.length ? record.services.map((service, serviceIndex) => <div className={styles.serviceLine} key={`${service.name}-${serviceIndex}`}><span>{service.name}<small>{service.durationMinutes !== undefined ? `${service.durationMinutes} min · ` : ""}{money(Number(service.amount) || 0)}</small>{service.modifiers?.map((modifier, modifierIndex) => <small className={styles.serviceModifier} key={`${modifier.name}-${modifierIndex}`}>↳ {modifier.name}{modifier.durationMinutes !== undefined ? ` · ${modifier.durationMinutes} min` : ""} · {money(Number(modifier.amount) || 0)}</small>)}</span></div>) : "—"}</div></td><td>{money(Number(record.serviceSubtotal))}</td><td>{money(Number(record.tipAmount))}{record.squareTipAmount !== null && <small>Square synced</small>}</td><td><span className={`reports-payment is-${record.paymentMethod.toLowerCase()}`}>{record.paymentMethod}</span></td><td>{record.squareOrderId ?? "—"}</td><td><button type="button" className={styles.editPayment} onClick={() => setPaymentTarget({ bookingId: record.bookingId, title: record.guestName, startAt: record.transactedAt })} aria-label={`Edit payment for ${record.guestName}`}>Edit</button></td></tr>)}
      {visibleRecords.length === 0 && <tr><td className="reports-empty" colSpan={10}>{reports.isLoading ? "Loading transactions…" : "No checkout transactions in this date range yet."}</td></tr>}
    </tbody></table></div>
    <p className="reports-payroll-note">Estimated turns = pre-tax service sales ÷ $15. Square tip sync refreshes recorded tips for matching orders; payment method remains the staff selection made at checkout.</p>
    {paymentTarget && <PaymentOverrideDialog target={paymentTarget} staffNames={technicianNames} onClose={() => setPaymentTarget(null)} onSaved={() => void reports.mutate()} />}
  </section>;
}
