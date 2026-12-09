import { and, eq } from "drizzle-orm";
import { reportsDb, retellCallContacts } from "@/data/reports-db";
import { isClearCustomerName, RetellApiError } from "@/lib/retell-nail";

export async function prepareRetellCallContact(callId: string, customerPhone: string) {
  const inserted = await reportsDb
    .insert(retellCallContacts)
    .values({ callId, customerName: "", customerPhone })
    .onConflictDoNothing({ target: retellCallContacts.callId })
    .returning({ callId: retellCallContacts.callId });

  if (inserted.length) return true;

  const [existing] = await reportsDb
    .select({ customerName: retellCallContacts.customerName, customerPhone: retellCallContacts.customerPhone })
    .from(retellCallContacts)
    .where(eq(retellCallContacts.callId, callId))
    .limit(1);

  if (!existing) throw new RetellApiError("The caller verification record could not be prepared.", 500);
  if (existing.customerPhone !== customerPhone) throw new RetellApiError("This call is already associated with a different phone number.", 409);
  return !isClearCustomerName(existing.customerName);
}

export async function findVerifiedRetellCallContact(callId: string) {
  const [contact] = await reportsDb
    .select({ customerName: retellCallContacts.customerName, customerPhone: retellCallContacts.customerPhone })
    .from(retellCallContacts)
    .where(eq(retellCallContacts.callId, callId))
    .limit(1);

  if (!isClearCustomerName(contact?.customerName)) return null;
  return contact;
}

export async function getPendingRetellCallContact(callId: string, customerPhone: string) {
  const [contact] = await reportsDb
    .select({ customerName: retellCallContacts.customerName, customerPhone: retellCallContacts.customerPhone })
    .from(retellCallContacts)
    .where(eq(retellCallContacts.callId, callId))
    .limit(1);

  if (!contact) throw new RetellApiError("This verification link is invalid or expired.", 404);
  if (contact.customerPhone !== customerPhone) {
    throw new RetellApiError("The submitted phone number does not match the number that received this link.", 409);
  }
  return contact;
}

export async function saveVerifiedRetellCallContact(callId: string, customerName: string, customerPhone: string) {
  if (!isClearCustomerName(customerName)) throw new RetellApiError("A clear customer name is required before saving caller verification.", 400);
  const [updated] = await reportsDb
    .update(retellCallContacts)
    .set({ customerName, customerPhone, updatedAt: new Date() })
    .where(and(
      eq(retellCallContacts.callId, callId),
      eq(retellCallContacts.customerPhone, customerPhone),
      eq(retellCallContacts.customerName, ""),
    ))
    .returning({ customerName: retellCallContacts.customerName, customerPhone: retellCallContacts.customerPhone });

  if (updated) return updated;

  const [existing] = await reportsDb
    .select({ customerName: retellCallContacts.customerName, customerPhone: retellCallContacts.customerPhone })
    .from(retellCallContacts)
    .where(eq(retellCallContacts.callId, callId))
    .limit(1);

  if (!existing) throw new RetellApiError("This verification link is invalid or expired.", 404);
  if (existing.customerPhone !== customerPhone) {
    throw new RetellApiError("The submitted phone number does not match the number that received this link.", 409);
  }
  if (isClearCustomerName(existing.customerName)) {
    if (existing.customerName === customerName) return existing;
    throw new RetellApiError("Caller verification was already completed for this call.", 409);
  }

  const [replaced] = await reportsDb
    .update(retellCallContacts)
    .set({ customerName, customerPhone, updatedAt: new Date() })
    .where(and(
      eq(retellCallContacts.callId, callId),
      eq(retellCallContacts.customerPhone, customerPhone),
      eq(retellCallContacts.customerName, existing.customerName),
    ))
    .returning({ customerName: retellCallContacts.customerName, customerPhone: retellCallContacts.customerPhone });

  if (replaced) return replaced;

  const [current] = await reportsDb
    .select({ customerName: retellCallContacts.customerName, customerPhone: retellCallContacts.customerPhone })
    .from(retellCallContacts)
    .where(eq(retellCallContacts.callId, callId))
    .limit(1);
  if (current?.customerPhone === customerPhone && current.customerName === customerName) return current;
  throw new RetellApiError("Caller verification was already completed for this call.", 409);
}
