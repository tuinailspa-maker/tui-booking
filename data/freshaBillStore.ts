import { sql } from "drizzle-orm";
import { reportsDb } from "@/data/reports-db";

export const FRESHA_TECHNICIANS = ["Nana", "Jenny", "Melika", "Option 1", "Option 2"] as const;
export type FreshaTechnician = (typeof FRESHA_TECHNICIANS)[number];

export type FreshaBill = {
  id: string;
  businessDate: string;
  technician: FreshaTechnician;
  revenue: number;
  tip: number;
  reference: string | null;
  updatedAt: string;
};

type FreshaBillRow = {
  id: string;
  business_date: string;
  technician: FreshaTechnician;
  revenue: string;
  tip: string;
  reference: string | null;
  updated_at: string | Date;
};

let ensured: Promise<unknown> | null = null;

function ensureTable() {
  ensured ??= reportsDb.execute(sql`
    CREATE TABLE IF NOT EXISTS fresha_manual_bills (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      business_date date NOT NULL,
      technician text NOT NULL,
      revenue numeric(10, 2) NOT NULL DEFAULT 0 CHECK (revenue >= 0),
      tip numeric(10, 2) NOT NULL DEFAULT 0 CHECK (tip >= 0),
      reference text,
      created_by text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS fresha_manual_bills_date_idx ON fresha_manual_bills (business_date, technician);
  `).catch((error) => {
    ensured = null;
    throw error;
  });
  return ensured;
}

function toBill(row: FreshaBillRow): FreshaBill {
  return {
    id: row.id,
    businessDate: String(row.business_date).slice(0, 10),
    technician: row.technician,
    revenue: Number(row.revenue),
    tip: Number(row.tip),
    reference: row.reference,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function listFreshaBills(date: string, technician?: string): Promise<FreshaBill[]> {
  await ensureTable();
  const result = await reportsDb.execute(sql`
    SELECT id, business_date::text AS business_date, technician, revenue, tip, reference, updated_at
    FROM fresha_manual_bills
    WHERE business_date = ${date}::date
      AND (${technician ?? null}::text IS NULL OR lower(technician) = lower(${technician ?? null}::text))
    ORDER BY created_at ASC
  `);
  return (result.rows as FreshaBillRow[]).map(toBill);
}

export async function createFreshaBill(input: { date: string; technician: FreshaTechnician; revenue: number; tip: number; reference: string | null; createdBy: string }) {
  await ensureTable();
  const result = await reportsDb.execute(sql`
    INSERT INTO fresha_manual_bills (business_date, technician, revenue, tip, reference, created_by)
    VALUES (${input.date}::date, ${input.technician}, ${input.revenue}, ${input.tip}, ${input.reference}, ${input.createdBy})
    RETURNING id, business_date::text AS business_date, technician, revenue, tip, reference, updated_at
  `);
  return toBill(result.rows[0] as FreshaBillRow);
}

export async function updateFreshaBill(id: string, input: { technician: FreshaTechnician; revenue: number; tip: number; reference: string | null }) {
  await ensureTable();
  const result = await reportsDb.execute(sql`
    UPDATE fresha_manual_bills
    SET technician = ${input.technician}, revenue = ${input.revenue}, tip = ${input.tip}, reference = ${input.reference}, updated_at = now()
    WHERE id = ${id}::uuid
    RETURNING id, business_date::text AS business_date, technician, revenue, tip, reference, updated_at
  `);
  const row = result.rows[0] as FreshaBillRow | undefined;
  return row ? toBill(row) : null;
}

export async function deleteFreshaBill(id: string) {
  await ensureTable();
  const result = await reportsDb.execute(sql`DELETE FROM fresha_manual_bills WHERE id = ${id}::uuid RETURNING id`);
  return result.rows.length > 0;
}
