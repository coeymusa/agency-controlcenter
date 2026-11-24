import { db, schema } from "./db";
import { desc, eq } from "drizzle-orm";

// The do-not-contact list. Deliberately NOT foreign-keyed to prospects with a
// cascade: deleting or re-importing a prospect must never forget that its
// address asked us to stop, bounced, or complained. Every send path checks it
// (lib/send-guard.ts) before anything leaves.

export const SUPPRESSION_REASONS = ["stop", "complaint", "bounce", "manual"] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export function normaliseEmail(input: string | null | undefined): string | null {
  if (!input) return null;
  const m = input.match(/<([^>]+)>/);
  const addr = (m ? m[1] : input).trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr) ? addr : null;
}

export async function addSuppression(input: {
  email: string;
  reason: SuppressionReason;
  source: string;
  note?: string | null;
  prospectId?: number | null;
  emailId?: number | null;
}): Promise<{ email: string; added: boolean } | null> {
  const email = normaliseEmail(input.email);
  if (!email) return null;
  const rows = await db
    .insert(schema.suppressions)
    .values({
      email,
      reason: input.reason,
      source: input.source,
      note: input.note ?? null,
      prospectId: input.prospectId ?? null,
      emailId: input.emailId ?? null,
    })
    .onConflictDoNothing({ target: schema.suppressions.email })
    .returning({ id: schema.suppressions.id });
  return { email, added: rows.length > 0 };
}

export async function findSuppression(input: string | null | undefined) {
  const email = normaliseEmail(input);
  if (!email) return null;
  const [row] = await db.select().from(schema.suppressions).where(eq(schema.suppressions.email, email)).limit(1);
  return row ?? null;
}

export async function removeSuppression(input: string): Promise<boolean> {
  const email = normaliseEmail(input);
  if (!email) return false;
  const rows = await db.delete(schema.suppressions).where(eq(schema.suppressions.email, email)).returning({ id: schema.suppressions.id });
  return rows.length > 0;
}

export async function listSuppressions() {
  return db.select().from(schema.suppressions).orderBy(desc(schema.suppressions.createdAt));
}

/** All suppressed addresses as a Set, for bulk checks (follow-up queue, backfills). */
export async function suppressedSet(): Promise<Set<string>> {
  const rows = await db.select({ email: schema.suppressions.email }).from(schema.suppressions);
  return new Set(rows.map((r) => r.email));
}
