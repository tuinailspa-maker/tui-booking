"use client";

import { type FormEvent, useMemo, useState } from "react";
import useSWR from "swr";
import { FRESHA_BILL_TECHNICIANS as TECHNICIANS, type FreshaBillTechnician as Technician, parseFreshaBillText } from "@/data/freshaBillParser";
import styles from "./fresha-revenue-panel.module.css";
type Bill = { id: string; businessDate: string; technician: Technician; revenue: number; tip: number; reference: string | null; updatedAt: string };
type Payload = { bills: Bill[]; role: "owner" | "staff" };
type Draft = { technician: Technician; revenue: string; tip: string; reference: string };

const CAD = new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" });
const EMPTY_DRAFT: Draft = { technician: "Nana", revenue: "", tip: "", reference: "" };

async function fetcher(url: string): Promise<Payload> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "Could not load Fresha bills.");
  return response.json();
}

async function send(method: "POST" | "PATCH" | "DELETE", url: string, body?: unknown) {
  const response = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "Request failed.");
}

function print58mm() {
  const root = document.documentElement;
  const page = document.createElement("style");
  page.textContent = "@page { size: 58mm auto; margin: 0; }";
  const cleanup = () => {
    root.classList.remove("fresha-print-58");
    page.remove();
    window.removeEventListener("afterprint", cleanup);
  };
  root.classList.add("fresha-print-58");
  document.head.appendChild(page);
  window.addEventListener("afterprint", cleanup);
  window.print();
}

function BillRow({ bill, editable, onSaved }: { bill: Bill; editable: boolean; onSaved: () => void }) {
  const [draft, setDraft] = useState<Draft>({ technician: bill.technician, revenue: bill.revenue.toFixed(2), tip: bill.tip.toFixed(2), reference: bill.reference ?? "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dirty = draft.technician !== bill.technician || Number(draft.revenue) !== bill.revenue || Number(draft.tip) !== bill.tip || draft.reference !== (bill.reference ?? "");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed.");
    } finally {
      setBusy(false);
    }
  }

  if (!editable) {
    return (
      <tr>
        <td>{bill.technician}</td>
        <td className={styles.num}>{CAD.format(bill.revenue)}</td>
        <td className={styles.num}>{CAD.format(bill.tip)}</td>
        <td>{bill.reference ?? "—"}</td>
        <td />
      </tr>
    );
  }

  return (
    <tr>
      <td>
        <select aria-label="Technician" value={draft.technician} onChange={(event) => setDraft({ ...draft, technician: event.target.value as Technician })}>
          {TECHNICIANS.map((name) => <option key={name}>{name}</option>)}
        </select>
      </td>
      <td><input aria-label="Revenue" inputMode="decimal" className={styles.num} value={draft.revenue} onChange={(event) => setDraft({ ...draft, revenue: event.target.value })} /></td>
      <td><input aria-label="Tip" inputMode="decimal" className={styles.num} value={draft.tip} onChange={(event) => setDraft({ ...draft, tip: event.target.value })} /></td>
      <td><input aria-label="Reference" value={draft.reference} onChange={(event) => setDraft({ ...draft, reference: event.target.value })} /></td>
      <td className={styles.actions}>
        <button type="button" disabled={!dirty || busy} onClick={() => run(() => send("PATCH", "/api/admin/fresha-bills", { id: bill.id, ...draft }))}>Lưu</button>
        <button type="button" className={styles.danger} disabled={busy} onClick={() => { if (window.confirm("Xóa bill này?")) run(() => send("DELETE", `/api/admin/fresha-bills?id=${bill.id}`)); }}>Xóa</button>
        {error && <span className={styles.error} role="alert">{error}</span>}
      </td>
    </tr>
  );
}

export function FreshaRevenuePanel({ date, dateLabel }: { date: string; dateLabel: string }) {
  const { data, error, isLoading, mutate } = useSWR(`/api/admin/fresha-bills?date=${date}`, fetcher);
  const bills = data?.bills ?? [];
  const isOwner = data?.role === "owner";
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [pasted, setPasted] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const totals = useMemo(() => {
    const rows = TECHNICIANS.map((name) => {
      const own = bills.filter((bill) => bill.technician === name);
      return { name, count: own.length, revenue: own.reduce((sum, bill) => sum + bill.revenue, 0), tip: own.reduce((sum, bill) => sum + bill.tip, 0) };
    }).filter((row) => isOwner || row.count > 0);
    return { rows, revenue: rows.reduce((sum, row) => sum + row.revenue, 0), tip: rows.reduce((sum, row) => sum + row.tip, 0), count: bills.length };
  }, [bills, isOwner]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setFormError(null);
    try {
      await send("POST", "/api/admin/fresha-bills", { date, ...draft, tip: draft.tip || "0" });
      setDraft({ ...EMPTY_DRAFT, technician: draft.technician });
      setPasted("");
      await mutate();
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : "Could not save.");
    } finally {
      setSaving(false);
    }
  }

  function applyPaste(text: string) {
    setPasted(text);
    if (text.trim()) setDraft((current) => ({ ...current, ...parseFreshaBillText(text) }));
  }

  return (
    <section className={styles.panel} aria-labelledby="fresha-revenue-title">
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>Fresha · doanh thu &amp; tip theo thợ</p>
          <h3 id="fresha-revenue-title" className={styles.title}>Tổng kết Fresha</h3>
          <p className={styles.note}>{dateLabel} · giờ Toronto</p>
        </div>
        <button type="button" className={styles.print} onClick={print58mm} disabled={bills.length === 0}>In 58mm</button>
      </header>

      {isLoading && <p className={styles.note} role="status">Đang tải bill Fresha…</p>}
      {error && <p className={styles.error} role="alert">{error.message}</p>}

      {isOwner && (
        <form className={styles.form} onSubmit={submit}>
          <label className={styles.paste}>
            <span>Dán nội dung bill Fresha để tự bóc tách (tuỳ chọn)</span>
            <textarea rows={2} value={pasted} onChange={(event) => applyPaste(event.target.value)} placeholder="VD: Nana · Subtotal $60.00 · Tip $10.00" />
          </label>
          <div className={styles.fields}>
            <label><span>Thợ</span>
              <select value={draft.technician} onChange={(event) => setDraft({ ...draft, technician: event.target.value as Technician })}>
                {TECHNICIANS.map((name) => <option key={name}>{name}</option>)}
              </select>
            </label>
            <label><span>Doanh thu ($)</span><input required inputMode="decimal" value={draft.revenue} onChange={(event) => setDraft({ ...draft, revenue: event.target.value })} /></label>
            <label><span>Tip ($)</span><input inputMode="decimal" value={draft.tip} onChange={(event) => setDraft({ ...draft, tip: event.target.value })} /></label>
            <label><span>Mã bill</span><input value={draft.reference} onChange={(event) => setDraft({ ...draft, reference: event.target.value })} /></label>
            <button type="submit" disabled={saving || !draft.revenue}>{saving ? "Đang lưu…" : "Thêm bill"}</button>
          </div>
          {formError && <p className={styles.error} role="alert">{formError}</p>}
        </form>
      )}

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="sr-only">Tổng doanh thu và tip Fresha theo thợ</caption>
          <thead><tr><th scope="col">Thợ</th><th scope="col">Bills</th><th scope="col" className={styles.num}>Doanh thu</th><th scope="col" className={styles.num}>Tip</th></tr></thead>
          <tbody>
            {totals.rows.map((row) => (
              <tr key={row.name}><th scope="row">{row.name}</th><td>{row.count}</td><td className={styles.num}>{CAD.format(row.revenue)}</td><td className={styles.num}>{CAD.format(row.tip)}</td></tr>
            ))}
          </tbody>
          <tfoot><tr><th scope="row">Tổng cộng</th><td>{totals.count}</td><td className={styles.num}>{CAD.format(totals.revenue)}</td><td className={styles.num}>{CAD.format(totals.tip)}</td></tr></tfoot>
        </table>
      </div>

      {bills.length > 0 && (
        <details className={styles.details}>
          <summary>Chi tiết {bills.length} bill{isOwner ? " · sửa nhanh" : ""}</summary>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr><th scope="col">Thợ</th><th scope="col" className={styles.num}>Doanh thu</th><th scope="col" className={styles.num}>Tip</th><th scope="col">Mã bill</th><th scope="col"><span className="sr-only">Thao tác</span></th></tr></thead>
              <tbody>
                {bills.map((bill) => <BillRow key={`${bill.id}-${bill.updatedAt}`} bill={bill} editable={isOwner} onSaved={() => mutate()} />)}
              </tbody>
            </table>
          </div>
        </details>
      )}

      <div className={styles.receipt} aria-hidden="true">
        <p className={styles.receiptTitle}>TUI NAIL SPA</p>
        <p>Tổng kết Fresha · {date}</p>
        <hr />
        {totals.rows.filter((row) => row.count > 0).map((row) => (
          <div key={row.name} className={styles.receiptRow}>
            <strong>{row.name} ({row.count})</strong>
            <span>DT {CAD.format(row.revenue)}</span>
            <span>Tip {CAD.format(row.tip)}</span>
          </div>
        ))}
        <hr />
        <div className={styles.receiptRow}>
          <strong>TỔNG CỘNG ({totals.count})</strong>
          <span>DT {CAD.format(totals.revenue)}</span>
          <span>Tip {CAD.format(totals.tip)}</span>
        </div>
      </div>
    </section>
  );
}
