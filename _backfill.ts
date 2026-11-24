import "dotenv/config";
import { db, schema } from "./lib/db";
import { isNull, eq, and, sql } from "drizzle-orm";

function extractAddr(s: string | null | undefined): string | null {
  if (!s) return null;
  const m = s.match(/<([^>]+)>|([\w.+-]+@[\w.-]+)/);
  const addr = (m?.[1] ?? m?.[2] ?? "").toLowerCase().trim();
  return addr || null;
}

async function main() {
  const orphans = await db.select().from(schema.events).where(and(eq(schema.events.type, "email_reply"), isNull(schema.events.prospectId)));
  console.log("Orphan email_reply events:", orphans.length);

  // Distribution: top fromAddr senders
  const bySender: Record<string, number> = {};
  for (const e of orphans) {
    const meta: any = e.metadata ?? {};
    const addr = extractAddr(meta.fromAddr) ?? "(missing)";
    bySender[addr] = (bySender[addr] ?? 0) + 1;
  }
  const top = Object.entries(bySender).sort((a, b) => b[1] - a[1]).slice(0, 15);
  console.log("\nTop 15 senders of orphans:");
  for (const [a, n] of top) console.log("  ", String(n).padStart(4), a);

  // Bounce-y subjects?
  const subjects: Record<string, number> = {};
  for (const e of orphans) {
    const meta: any = e.metadata ?? {};
    const s = (meta.subject ?? "").toLowerCase();
    const tag = /undeliver|bounce|mail delivery|delivery (failure|status)|out of office|automatic reply|autoreply/.test(s) ? "BOUNCE/AUTO" : "other";
    subjects[tag] = (subjects[tag] ?? 0) + 1;
  }
  console.log("\nBy subject pattern:", subjects);

  // Try matching by exact contactEmail or by domain
  const prospects = await db.select().from(schema.prospects);
  const byExactEmail = new Map<string, number>();
  const byDomain = new Map<string, number>();
  for (const p of prospects) {
    if (!p.contactEmail) continue;
    const addr = p.contactEmail.toLowerCase();
    byExactEmail.set(addr, p.id);
    const domain = addr.split("@")[1];
    if (domain && !byDomain.has(domain)) byDomain.set(domain, p.id);
  }
  let exactMatches = 0, domainMatches = 0;
  const updates: { id: number; pid: number; via: string }[] = [];
  for (const e of orphans) {
    const meta: any = e.metadata ?? {};
    const addr = extractAddr(meta.fromAddr);
    if (!addr) continue;
    if (byExactEmail.has(addr)) { exactMatches++; updates.push({ id: e.id, pid: byExactEmail.get(addr)!, via: "exact" }); continue; }
    const domain = addr.split("@")[1];
    if (domain && byDomain.has(domain) && !/^(mail|noreply|no-reply|bounce|postmaster|mailer-daemon)/.test(addr)) {
      domainMatches++; updates.push({ id: e.id, pid: byDomain.get(domain)!, via: "domain" });
    }
  }
  console.log("\nBackfill potential:");
  console.log("  Exact contactEmail matches:", exactMatches);
  console.log("  Domain-only matches:", domainMatches);
  console.log("  Total fixable:", updates.length);
  console.log("  Truly unmatchable:", orphans.length - updates.length);
  console.log("\nNo writes performed. Re-run with APPLY=1 to update.");

  if (process.env.APPLY === "1" && updates.length > 0) {
    console.log("\nApplying " + updates.length + " updates...");
    for (const u of updates) {
      await db.update(schema.events).set({ prospectId: u.pid }).where(eq(schema.events.id, u.id));
    }
    console.log("Done.");
  }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
