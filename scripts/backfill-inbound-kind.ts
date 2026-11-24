#!/usr/bin/env tsx
/**
 * Classify every inbound email already in the database with the same rules
 * the live paths now use (lib/inbound-triage.ts), and build the
 * do-not-contact list from what is found. Doubles as the compliance audit
 * the Jev report asked for: who asked us to stop, and were they emailed again.
 *
 *   tsx scripts/backfill-inbound-kind.ts                 dry run: prints the audit, writes nothing
 *   tsx scripts/backfill-inbound-kind.ts --apply         sets emails.inbound_kind, adds suppressions
 *   tsx scripts/backfill-inbound-kind.ts --apply --fix-status
 *        also moves prospects whose `replied` status rests only on auto-replies or
 *        bounces back to the highest status the events actually support
 *
 * Headers are not stored for old rows, so this relies on sender, subject and
 * body. Live traffic from now on also has the headers.
 */
import "dotenv/config";
import { db, schema, ensureSchema } from "../lib/db";
import { classifyInbound, type InboundKind } from "../lib/inbound-triage";
import { addSuppression, normaliseEmail } from "../lib/suppressions";
import { and, desc, eq } from "drizzle-orm";

const APPLY = process.argv.includes("--apply");
const FIX_STATUS = process.argv.includes("--fix-status");

// Explicit columns so the dry run works before the schema (inbound_kind,
// suppressions) has been applied; --apply runs ensureSchema first.
const INBOUND_COLS = {
  id: schema.emails.id,
  prospectId: schema.emails.prospectId,
  subject: schema.emails.subject,
  bodyText: schema.emails.bodyText,
  bodyHtml: schema.emails.bodyHtml,
  fromAddr: schema.emails.fromAddr,
  sentAt: schema.emails.sentAt,
  createdAt: schema.emails.createdAt,
};
type Row = { [K in keyof typeof INBOUND_COLS]: (typeof INBOUND_COLS)[K]["_"]["data"] | null } & { id: number; prospectId: number; subject: string; createdAt: Date };

function when(e: Row): string {
  return new Date(e.sentAt ?? e.createdAt).toISOString().slice(0, 10);
}

async function main() {
  if (APPLY) await ensureSchema();

  const inbound: Row[] = await db
    .select(INBOUND_COLS)
    .from(schema.emails)
    .where(eq(schema.emails.direction, "inbound"))
    .orderBy(desc(schema.emails.sentAt));
  const prospects = await db.select().from(schema.prospects);
  const byId = new Map(prospects.map((p) => [p.id, p]));

  const counts: Record<InboundKind, number> = { human: 0, auto_reply: 0, bounce: 0, stop: 0 };
  const results: { e: Row; kind: InboundKind; reason: string }[] = [];
  for (const e of inbound) {
    const v = classifyInbound({ fromAddr: e.fromAddr, subject: e.subject, bodyText: e.bodyText, bodyHtml: e.bodyHtml });
    counts[v.kind]++;
    results.push({ e, kind: v.kind, reason: v.reason });
  }

  console.log(`Inbound emails: ${inbound.length}`);
  console.log(`  human       ${counts.human}`);
  console.log(`  auto_reply  ${counts.auto_reply}`);
  console.log(`  bounce      ${counts.bounce}`);
  console.log(`  stop        ${counts.stop}`);

  const describe = (r: { e: Row; reason: string }) => {
    const p = byId.get(r.e.prospectId);
    return `  ${when(r.e)}  ${p?.slug ?? "#" + r.e.prospectId}  <${r.e.fromAddr ?? "?"}>  "${r.e.subject.slice(0, 60)}"  (${r.reason})`;
  };

  const stops = results.filter((r) => r.kind === "stop");
  const bounces = results.filter((r) => r.kind === "bounce");
  const autos = results.filter((r) => r.kind === "auto_reply");

  console.log(`\nSTOP requests (${stops.length}):`);
  for (const r of stops) {
    console.log(describe(r));
    // Compliance check: did anything go out to this prospect after they said stop?
    const [later] = await db
      .select({ id: schema.emails.id, sentAt: schema.emails.sentAt, subject: schema.emails.subject })
      .from(schema.emails)
      .where(and(eq(schema.emails.prospectId, r.e.prospectId), eq(schema.emails.direction, "outbound")))
      .orderBy(desc(schema.emails.sentAt))
      .limit(1);
    if (later?.sentAt && r.e.sentAt && new Date(later.sentAt) > new Date(r.e.sentAt)) {
      console.log(`      !! emailed again on ${new Date(later.sentAt).toISOString().slice(0, 10)}: "${later.subject.slice(0, 50)}"`);
    }
  }
  console.log(`\nBounces (${bounces.length}):`);
  for (const r of bounces) console.log(describe(r));
  console.log(`\nAuto-replies (${autos.length}):`);
  for (const r of autos) console.log(describe(r));

  // Prospects whose `replied` status has no human reply behind it.
  const humanP = new Set(results.filter((r) => r.kind === "human").map((r) => r.e.prospectId));
  const nonHumanP = new Set(results.filter((r) => r.kind !== "human").map((r) => r.e.prospectId));
  const wrongReplied = prospects.filter((p) => p.status === "replied" && nonHumanP.has(p.id) && !humanP.has(p.id));
  const fixes: { p: (typeof prospects)[number]; to: "emailed" | "opened" | "clicked" }[] = [];
  for (const p of wrongReplied) {
    const evs = await db.select({ type: schema.events.type }).from(schema.events).where(eq(schema.events.prospectId, p.id));
    const types = new Set(evs.map((x) => x.type));
    const to = types.has("link_click") ? "clicked" : types.has("email_open") ? "opened" : "emailed";
    fixes.push({ p, to });
  }
  console.log(`\nProspects marked replied by an auto-reply or bounce only (${fixes.length}):`);
  for (const f of fixes) console.log(`  ${f.p.slug}: replied → ${f.to}`);

  if (!APPLY) {
    console.log("\nDry run. Re-run with --apply to write inbound_kind and suppressions, add --fix-status to correct the statuses above.");
    return;
  }

  let written = 0;
  for (const r of results) {
    await db.update(schema.emails).set({ inboundKind: r.kind }).where(eq(schema.emails.id, r.e.id));
    written++;
  }
  let suppressed = 0;
  for (const r of stops) {
    const s = await addSuppression({ email: r.e.fromAddr ?? "", reason: "stop", source: "backfill", note: r.reason, prospectId: r.e.prospectId, emailId: r.e.id });
    if (s?.added) suppressed++;
  }
  for (const r of bounces) {
    const p = byId.get(r.e.prospectId);
    const target = normaliseEmail(p?.contactEmail);
    if (!target) continue;
    const s = await addSuppression({ email: target, reason: "bounce", source: "backfill", note: r.reason, prospectId: r.e.prospectId, emailId: r.e.id });
    if (s?.added) suppressed++;
  }
  console.log(`\nWrote inbound_kind on ${written} rows; added ${suppressed} suppressions.`);

  if (FIX_STATUS) {
    for (const f of fixes) {
      await db.update(schema.prospects).set({ status: f.to, updatedAt: new Date() }).where(eq(schema.prospects.id, f.p.id));
      await db.insert(schema.events).values({
        type: "status_change",
        prospectId: f.p.id,
        metadata: { from: "replied", to: f.to, via: "backfill", reason: "replied status came from an auto-reply or bounce only" },
      });
    }
    console.log(`Corrected ${fixes.length} prospect statuses.`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
