import { sql } from "drizzle-orm";
import { reportsDb } from "@/data/reports-db";

export async function saveRetellCallback(input: {
  callerName: string;
  callerPhone: string;
  reason: string;
  language: "vi" | "en" | "fr";
}) {
  const result = await reportsDb.execute(sql`
    INSERT INTO retell_nail_callback_requests (caller_name, caller_phone, reason, language)
    VALUES (${input.callerName}, ${input.callerPhone}, ${input.reason}, ${input.language})
    RETURNING id, created_at
  `);
  const row = result.rows[0] as { id: string; created_at: Date | string };
  return { id: row.id, createdAt: new Date(row.created_at).toISOString() };
}
