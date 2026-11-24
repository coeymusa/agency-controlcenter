import { db, schema } from "./db";
import { eq } from "drizzle-orm";
import { advanceStatus } from "./status";
import { addSuppression, normaliseEmail } from "./suppressions";

// Deterministic triage of an inbound message. No model involved: headers,
// sender, subject and a few unambiguous phrases decide. Anything not caught
// here is a human reply and is treated as one.
//
//   human       → prospect advances to `replied`
//   auto_reply  → status untouched, follow-ups paused a week (out-of-office)
//   bounce      → the address we wrote to is suppressed (reason: bounce)
//   stop        → the sender is suppressed (reason: stop), prospect → lost
//
// Before this, every inbound message set `replied`: an out-of-office silently
// removed the prospect from the follow-up queue for good, and a "please stop
// emailing me" could be emailed again by the next batch.

export const INBOUND_KINDS = ["human", "auto_reply", "bounce", "stop"] as const;
export type InboundKind = (typeof INBOUND_KINDS)[number];

export type HeaderMap = Record<string, string>;

/** Accepts Resend/Graph/Gmail header shapes and returns a lower-cased name → value map. */
export function headersFrom(input: unknown): HeaderMap {
  const out: HeaderMap = {};
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const h of input) {
      if (h && typeof h === "object" && "name" in h) {
        const name = String((h as { name: unknown }).name ?? "").toLowerCase();
        const value = String((h as { value?: unknown }).value ?? "");
        if (name) out[name] = out[name] ? out[name] + ", " + value : value;
      }
    }
    return out;
  }
  if (typeof input === "object") {
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k.toLowerCase()] = Array.isArray(v) ? v.map(String).join(", ") : String(v ?? "");
    }
  }
  return out;
}

const BOUNCE_SENDER = /^(mailer-daemon|postmaster|mail-daemon|bounce[s]?|no-?reply\+bounce)@/i;
const BOUNCE_SUBJECT =
  /\b(undeliver(able|ed)|delivery (status|failure|notification|has failed)|mail delivery (failed|subsystem)|returned mail|failure notice|could not be delivered|delivery incomplete|message not delivered|non.?delivery|rejected by the recipient)\b/i;

const AUTO_SUBJECT =
  /\b(automatic reply|auto[- ]?reply|autoreply|auto[- ]?response|automated response|out of (the )?office|out of office|ooo\b|away from (my|the) (desk|office)|on (annual |maternity |paternity |sick )?leave|currently (away|travelling|traveling)|on holiday|on vacation|abwesenheit(snotiz)?|réponse automatique|absence du bureau)\b/i;

// Only the reply's own words count: quoted text is stripped first so a
// customer forwarding our email never triggers this on our own wording.
const STOP_PHRASES =
  /\b(unsubscribe(\s+me)?|remove (me|us|my (email|address))( from (your|the|this) (list|mailing list|database|emails?))?|stop (emailing|contacting|sending|messaging|spamming)( me| us)?|do not (contact|email|message) (me|us)( again)?|don'?t (contact|email|message) (me|us)( again)?|take (me|us) off (your|the|this) (list|mailing list|emails?)|opt (me|us) out|no further (contact|emails?|correspondence|communication)|not (to )?be contacted( again)?|cease (all )?(contact|communication|emails?)|delete (my|our) (details|data|email|address)|report(ing)? (this|you) (as spam|to the ico)|this is spam)\b/i;

export function stripQuoted(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*(-----\s*original message\s*-----|from:\s.+|on .{6,120} wrote:\s*$|_{10,}|-{10,})/i.test(line)) break;
    if (/^\s*(sent from my (iphone|ipad|android|samsung|galaxy|mobile)|get outlook for (ios|android))/i.test(line)) continue;
    out.push(line);
  }
  return out.join("\n");
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function classifyInbound(m: {
  headers?: HeaderMap | null;
  fromAddr?: string | null;
  subject?: string | null;
  bodyText?: string | null;
  bodyHtml?: string | null;
}): { kind: InboundKind; reason: string } {
  const h = m.headers ?? {};
  const from = normaliseEmail(m.fromAddr) ?? (m.fromAddr ?? "").toLowerCase();
  const subject = m.subject ?? "";

  // 1. Bounces / delivery status notifications
  if (BOUNCE_SENDER.test(from)) return { kind: "bounce", reason: "sender:" + from.split("@")[0] };
  if (/multipart\/report/i.test(h["content-type"] ?? "") && /delivery-status/i.test(h["content-type"] ?? "")) {
    return { kind: "bounce", reason: "content-type:delivery-status" };
  }
  if (h["x-failed-recipients"]) return { kind: "bounce", reason: "header:x-failed-recipients" };
  if (BOUNCE_SUBJECT.test(subject)) return { kind: "bounce", reason: "subject:bounce" };

  // 2. Automatic replies (RFC 3834 and the usual vendor headers)
  const autoSubmitted = (h["auto-submitted"] ?? "").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return { kind: "auto_reply", reason: "header:auto-submitted=" + autoSubmitted };
  const precedence = (h["precedence"] ?? "").toLowerCase();
  if (/^(bulk|junk|auto_reply|list)$/.test(precedence)) return { kind: "auto_reply", reason: "header:precedence=" + precedence };
  if (h["x-autoreply"] || h["x-autorespond"] || h["x-auto-response"]) return { kind: "auto_reply", reason: "header:x-autoreply" };
  if (/\b(oof|autoreply|all)\b/i.test(h["x-auto-response-suppress"] ?? "")) return { kind: "auto_reply", reason: "header:x-auto-response-suppress" };
  if (/^auto/i.test(h["x-ms-exchange-generated-message-source"] ?? "")) return { kind: "auto_reply", reason: "header:exchange-generated" };
  if (AUTO_SUBJECT.test(subject)) return { kind: "auto_reply", reason: "subject:auto" };

  // 3. Explicit stop requests, judged on the reply's own words only
  const own = stripQuoted(m.bodyText ?? (m.bodyHtml ? htmlToText(m.bodyHtml) : "")).slice(0, 4000);
  const stop = own.match(STOP_PHRASES);
  if (stop) return { kind: "stop", reason: "phrase:" + stop[0].toLowerCase().slice(0, 40) };
  if (AUTO_SUBJECT.test(own.slice(0, 200))) return { kind: "auto_reply", reason: "body:auto" };

  return { kind: "human", reason: "default" };
}

const SNOOZE_AFTER_AUTO_REPLY_MS = 7 * 86400_000;

/**
 * Persist the triage result and apply its effect on the prospect. Call after
 * the inbound `emails` row exists. Inserts the `email_reply` event itself, so
 * callers must not add their own.
 */
export async function applyInbound(args: {
  emailId: number;
  prospectId: number;
  kind: InboundKind;
  reason: string;
  fromAddr: string | null;
  subject: string | null;
  via: string;
  extra?: Record<string, unknown>;
}): Promise<{ kind: InboundKind; statusChanged: boolean; suppressed: string | null }> {
  const { emailId, prospectId, kind, reason, via } = args;
  const now = new Date();
  await db.update(schema.emails).set({ inboundKind: kind }).where(eq(schema.emails.id, emailId));

  await db.insert(schema.events).values({
    type: "email_reply",
    emailId,
    prospectId,
    metadata: { subject: args.subject, kind, reason, via, ...(args.extra ?? {}) },
  });

  let statusChanged = false;
  let suppressed: string | null = null;

  if (kind === "human") {
    statusChanged = (await advanceStatus(prospectId, "replied", via)).changed;
  } else if (kind === "auto_reply") {
    const [p] = await db.select().from(schema.prospects).where(eq(schema.prospects.id, prospectId)).limit(1);
    const until = new Date(now.getTime() + SNOOZE_AFTER_AUTO_REPLY_MS);
    if (p && (!p.snoozedUntil || new Date(p.snoozedUntil) < until)) {
      await db.update(schema.prospects).set({ snoozedUntil: until, updatedAt: now }).where(eq(schema.prospects.id, prospectId));
      await db.insert(schema.events).values({
        type: "note",
        prospectId,
        emailId,
        metadata: { note: "auto-reply received; follow-ups paused 7 days", snoozedUntil: until.toISOString(), via },
      });
    }
  } else if (kind === "bounce") {
    const [p] = await db.select().from(schema.prospects).where(eq(schema.prospects.id, prospectId)).limit(1);
    const target = p?.contactEmail ?? null;
    if (target) {
      const r = await addSuppression({ email: target, reason: "bounce", source: via, note: reason, prospectId, emailId });
      suppressed = r?.email ?? null;
    }
  } else if (kind === "stop") {
    const r = await addSuppression({ email: args.fromAddr ?? "", reason: "stop", source: via, note: reason, prospectId, emailId });
    suppressed = r?.email ?? null;
    const [p] = await db.select({ status: schema.prospects.status }).from(schema.prospects).where(eq(schema.prospects.id, prospectId)).limit(1);
    if (p && p.status !== "lost") {
      await db.update(schema.prospects).set({ status: "lost", updatedAt: now }).where(eq(schema.prospects.id, prospectId));
      await db.insert(schema.events).values({
        type: "status_change",
        prospectId,
        emailId,
        metadata: { from: p.status, to: "lost", via, automatic: true, reason: "stop request" },
      });
      statusChanged = true;
    }
  }

  return { kind, statusChanged, suppressed };
}
