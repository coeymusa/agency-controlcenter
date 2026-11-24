import { db, schema } from "./db";
import { eq } from "drizzle-orm";

// Pipeline order. Automatic signals (a send, an open, a click, a reply) may
// only move a prospect FORWARD along this line and never touch a terminal
// state. Before this existed, a tracking pixel quoted back in a reply reset a
// `replied` prospect to `opened`, and every follow-up send reset `clicked`
// to `emailed`. Manual status changes (UI, API) bypass this on purpose.
export const STATUS_RANK: Record<string, number> = {
  lead: 0,
  researched: 1,
  mock_built: 2,
  emailed: 3,
  opened: 4,
  clicked: 5,
  replied: 6,
  meeting: 7,
  won: 8,
};

export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["won", "lost", "ignored"]);

export type AutoStatus = "emailed" | "opened" | "clicked" | "replied";

export async function advanceStatus(
  prospectId: number,
  to: AutoStatus,
  via: string,
): Promise<{ changed: boolean; from: string | null }> {
  const [p] = await db
    .select({ status: schema.prospects.status })
    .from(schema.prospects)
    .where(eq(schema.prospects.id, prospectId))
    .limit(1);
  if (!p) return { changed: false, from: null };
  if (TERMINAL_STATUSES.has(p.status)) return { changed: false, from: p.status };
  if ((STATUS_RANK[p.status] ?? -1) >= STATUS_RANK[to]) return { changed: false, from: p.status };

  await db
    .update(schema.prospects)
    .set({ status: to, updatedAt: new Date() })
    .where(eq(schema.prospects.id, prospectId));
  await db.insert(schema.events).values({
    type: "status_change",
    prospectId,
    metadata: { from: p.status, to, via, automatic: true },
  });
  return { changed: true, from: p.status };
}
