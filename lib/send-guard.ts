import { db, schema } from "./db";
import { and, desc, eq, isNull, or } from "drizzle-orm";
import { findSuppression } from "./suppressions";

// Runs before anything leaves through Resend on a prospect's behalf
// (app/api/emails/send and the scheduled dispatcher). Two blocks:
//
//   suppressed    the address asked us to stop, bounced, or complained.
//                 Never overridable from a send: remove the suppression
//                 deliberately on /suppressions if it was wrong.
//   unread_reply  a human wrote back after our last email and nobody has
//                 opened that reply yet. Overridable with `force` for the
//                 rare "I read it in Outlook" case.

export type SendCheck =
  | { ok: true }
  | { ok: false; code: "suppressed" | "unread_reply"; reason: string };

export async function checkSendable(opts: { prospectId: number; to: string; force?: boolean }): Promise<SendCheck> {
  const sup = await findSuppression(opts.to);
  if (sup) {
    return {
      ok: false,
      code: "suppressed",
      reason: `${sup.email} is on the do-not-contact list (${sup.reason}, ${new Date(sup.createdAt).toISOString().slice(0, 10)}${sup.note ? ", " + sup.note : ""})`,
    };
  }

  if (!opts.force) {
    const [lastOut] = await db
      .select({ sentAt: schema.emails.sentAt, createdAt: schema.emails.createdAt })
      .from(schema.emails)
      .where(and(eq(schema.emails.prospectId, opts.prospectId), eq(schema.emails.direction, "outbound")))
      .orderBy(desc(schema.emails.sentAt))
      .limit(1);
    const lastOutAt = lastOut ? (lastOut.sentAt ?? lastOut.createdAt) : null;

    const [unread] = await db
      .select({ id: schema.emails.id, sentAt: schema.emails.sentAt, createdAt: schema.emails.createdAt, subject: schema.emails.subject })
      .from(schema.emails)
      .where(
        and(
          eq(schema.emails.prospectId, opts.prospectId),
          eq(schema.emails.direction, "inbound"),
          isNull(schema.emails.readAt),
          isNull(schema.emails.archivedAt),
          // unknown kind (pre-backfill rows) counts as human: safer to block
          or(eq(schema.emails.inboundKind, "human"), isNull(schema.emails.inboundKind)),
        ),
      )
      .orderBy(desc(schema.emails.sentAt))
      .limit(1);

    if (unread) {
      const unreadAt = unread.sentAt ?? unread.createdAt;
      if (!lastOutAt || new Date(unreadAt) > new Date(lastOutAt)) {
        return {
          ok: false,
          code: "unread_reply",
          reason: `they replied ("${unread.subject}", ${new Date(unreadAt).toISOString().slice(0, 10)}) and it is unread; read it first or send with force`,
        };
      }
    }
  }

  return { ok: true };
}
