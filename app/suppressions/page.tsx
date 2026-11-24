import Link from "next/link";
import { db, schema } from "@/lib/db";
import { listSuppressions } from "@/lib/suppressions";
import { inArray } from "drizzle-orm";
import { AddSuppressionForm, RemoveSuppressionButton } from "./SuppressionForm";

export const dynamic = "force-dynamic";

const REASON_PILL: Record<string, string> = {
  stop: "red",
  complaint: "red",
  bounce: "amber",
  manual: "slate",
};

export default async function Suppressions() {
  const rows = await listSuppressions();
  const prospectIds = Array.from(new Set(rows.map((r) => r.prospectId).filter((x): x is number => typeof x === "number")));
  const prospects = prospectIds.length
    ? await db
        .select({ id: schema.prospects.id, slug: schema.prospects.slug, business: schema.prospects.business })
        .from(schema.prospects)
        .where(inArray(schema.prospects.id, prospectIds))
    : [];
  const prospectById = new Map(prospects.map((p) => [p.id, p]));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div>
        <h1 style={{ fontSize: 20, fontWeight: 600, margin: 0 }}>Do not contact</h1>
        <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
          Addresses that asked us to stop, bounced, or reported us. Every send path checks this list first and refuses.
          Removing an address here is the only way to email it again.
        </div>
      </div>

      <div className="card" style={{ padding: 12 }}>
        <AddSuppressionForm />
      </div>

      <div className="card" style={{ overflow: "hidden" }}>
        <div style={{ padding: "10px 16px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{rows.length} suppressed</div>
          <div className="dim" style={{ fontSize: 11 }}>stop and complaint entries are UK GDPR / PECR obligations, not preferences</div>
        </div>
        {rows.length === 0 ? (
          <div style={{ padding: 30, textAlign: "center" }}>
            <span className="dim">Nobody has asked us to stop yet.</span>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Address</th>
                <th>Reason</th>
                <th>Prospect</th>
                <th>Source</th>
                <th>Note</th>
                <th>Added</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const p = r.prospectId ? prospectById.get(r.prospectId) : undefined;
                return (
                  <tr key={r.id}>
                    <td style={{ fontFamily: "ui-monospace, monospace", fontSize: 12 }}>{r.email}</td>
                    <td>
                      <span className={`pill ${REASON_PILL[r.reason] ?? "slate"}`}>{r.reason}</span>
                    </td>
                    <td>
                      {p ? (
                        <Link href={`/prospects/${p.slug}`} className="link">{p.business}</Link>
                      ) : (
                        <span className="dim">—</span>
                      )}
                    </td>
                    <td className="dim" style={{ fontSize: 12 }}>{r.source}</td>
                    <td className="dim" style={{ fontSize: 12, maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.note ?? "—"}</td>
                    <td className="dim" style={{ fontSize: 12 }}>{new Date(r.createdAt).toLocaleDateString()}</td>
                    <td>
                      <RemoveSuppressionButton email={r.email} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
