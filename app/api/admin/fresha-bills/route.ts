import { NextResponse } from "next/server";
import { verifyAdminSession } from "@/data/teamAccess";
import {
  FRESHA_TECHNICIANS,
  type FreshaTechnician,
  createFreshaBill,
  deleteFreshaBill,
  listFreshaBills,
  updateFreshaBill,
} from "@/data/freshaBillStore";

const NO_STORE = { "Cache-Control": "no-store" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AMOUNT = 10_000;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
}

function amount(value: unknown) {
  const number = typeof value === "string" ? Number(value.replace(",", ".")) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < 0 || number > MAX_AMOUNT) return null;
  return Math.round(number * 100) / 100;
}

function parseBillFields(body: Record<string, unknown>) {
  const technician = FRESHA_TECHNICIANS.find((name) => name === body.technician) as FreshaTechnician | undefined;
  const revenue = amount(body.revenue);
  const tip = amount(body.tip ?? 0);
  const reference = typeof body.reference === "string" ? body.reference.replace(/[^\w #-]/g, "").trim().slice(0, 40) || null : null;
  if (!technician) return { error: "Choose a valid technician." } as const;
  if (revenue === null || tip === null) return { error: `Amounts must be between 0 and ${MAX_AMOUNT}.` } as const;
  return { technician, revenue, tip, reference } as const;
}

async function ownerSession(request: Request) {
  const session = await verifyAdminSession(request);
  if (!session) return { response: json({ error: "Admin authentication required." }, 401) } as const;
  if (session.role !== "owner") return { response: json({ error: "Only the owner can edit Fresha bills." }, 403) } as const;
  return { session } as const;
}

async function readBody(request: Request) {
  const body = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function logFailure(event: string, error: unknown) {
  console.error(JSON.stringify({ service: "admin-fresha-bills", event, error: error instanceof Error ? error.message.slice(0, 300) : String(error) }));
}

export async function GET(request: Request) {
  const session = await verifyAdminSession(request);
  if (!session) return json({ error: "Admin authentication required." }, 401);
  const date = new URL(request.url).searchParams.get("date");
  if (!isDate(date)) return json({ error: "A valid date (YYYY-MM-DD) is required." }, 400);
  try {
    const bills = await listFreshaBills(date, session.role === "owner" ? undefined : session.name);
    return json({ bills, role: session.role, technicians: FRESHA_TECHNICIANS });
  } catch (error) {
    logFailure("list_failed", error);
    return json({ error: "Could not load Fresha bills." }, 500);
  }
}

export async function POST(request: Request) {
  const auth = await ownerSession(request);
  if ("response" in auth) return auth.response;
  const body = await readBody(request);
  if (!body || !isDate(body.date)) return json({ error: "A valid date is required." }, 400);
  const fields = parseBillFields(body);
  if ("error" in fields) return json({ error: fields.error }, 400);
  try {
    const bill = await createFreshaBill({ date: body.date, ...fields, createdBy: auth.session.name });
    return json({ bill }, 201);
  } catch (error) {
    logFailure("create_failed", error);
    return json({ error: "Could not save the Fresha bill." }, 500);
  }
}

export async function PATCH(request: Request) {
  const auth = await ownerSession(request);
  if ("response" in auth) return auth.response;
  const body = await readBody(request);
  if (!body || typeof body.id !== "string" || !UUID.test(body.id)) return json({ error: "A valid bill id is required." }, 400);
  const fields = parseBillFields(body);
  if ("error" in fields) return json({ error: fields.error }, 400);
  try {
    const bill = await updateFreshaBill(body.id, fields);
    return bill ? json({ bill }) : json({ error: "Bill not found." }, 404);
  } catch (error) {
    logFailure("update_failed", error);
    return json({ error: "Could not update the Fresha bill." }, 500);
  }
}

export async function DELETE(request: Request) {
  const auth = await ownerSession(request);
  if ("response" in auth) return auth.response;
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!UUID.test(id)) return json({ error: "A valid bill id is required." }, 400);
  try {
    return (await deleteFreshaBill(id)) ? json({ ok: true }) : json({ error: "Bill not found." }, 404);
  } catch (error) {
    logFailure("delete_failed", error);
    return json({ error: "Could not delete the Fresha bill." }, 500);
  }
}
