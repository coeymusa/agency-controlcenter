import { NextRequest, NextResponse } from "next/server";
import { db, schema } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { resendSend, textToHtml } from "@/lib/resend";
import { applyInbound, classifyInbound, headersFrom, type HeaderMap } from "@/lib/inbound-triage";
import { addSuppression } from "@/lib/suppressions";
import { eq, or, desc } from "drizzle-orm";
import crypto from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One Resend webhook endpoint for every event type:
//   email.received            inbound mail → triage (lib/inbound-triage.ts)
//   email.bounced             hard bounce → recipient suppressed
//   email.complained          spam complaint → recipient suppressed
//   anything else             acknowledged and ignored
//
// The Svix signature is REQUIRED. Without RESEND_INBOUND_SECRET in /settings
// the endpoint refuses every call (503) rather than accepting unauthenticated
// payloads that can set prospect status and inject HTML into the dashboard.

// Svix-style signature verification. Resend uses the Svix infra so the headers
// are `svix-id`, `svix-timestamp`, `svix-signature`. The secret comes back as
// `whsec_<base64>` — decode the part after the prefix to get the raw HMAC key.
function verifySvix(rawBody: string, headers: Headers, secret: string): boolean {
  const svixId = headers.get("svix-id") ?? headers.get("webhook-id");
  const svixTs = headers.get("svix-timestamp") ?? headers.get("webhook-timestamp");
  const svixSig = headers.get("svix-signature") ?? headers.get("webhook-signature");
  if (!svixId || !svixTs || !svixSig) return false;

  // Replay window: Svix recommends rejecting timestamps more than 5 minutes off.
  const ts = Number(svixTs);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;

  const secretBytes = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice(6), "base64")
    : Buffer.from(secret);

  const payload = `${svixId}.${svixTs}.${rawBody}`;
  const expected = crypto.createHmac("sha256", secretBytes).update(payload).digest("base64");

  return svixSig.split(" ").some((entry) => {
    const [v, sig] = entry.split(",");
    if (v !== "v1" || !sig) return false;
    if (sig.length !== expected.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(sig, "utf8"), Buffer.from(expected, "utf8"));
    } catch {
      return false;
    }
  });
}

// Resend's inbound webhook payload is light — just metadata. The full message
// (html, text AND headers) comes from the API. Headers are what the triage
// needs to tell an out-of-office from a human, so this is always fetched.
async function fetchInbound(
  emailId: string,
  apiKey: string,
): Promise<{ html: string | null; text: string | null; headers: HeaderMap }> {
  try {
    const res = await fetch(`https://api.resend.com/emails/inbound/${emailId}`, {
      headers: { Authorization: "Bearer " + apiKey },
    });
    if (!res.ok) return { html: null, text: null, headers: {} };
    const j = (await res.json()) as { html?: string | null; text?: string | null; headers?: unknown };
    return { html: j.html ?? null, text: j.text ?? null, headers: headersFrom(j.headers) };
  } catch {
    return { html: null, text: null, headers: {} };
  }
}

function extractEmail(s: string | { email?: string; name?: string } | undefined | null): string {
  if (!s) return "";
  if (typeof s === "string") {
    // Either bare address or `Name <email>` form
    const m = s.match(/<([^>]+)>/);
    return (m ? m[1] : s).trim();
  }
  return s.email ?? "";
}

function recipientsOf(to: unknown): string[] {
  if (Array.isArray(to)) return to.map((t) => extractEmail(t as string)).filter(Boolean);
  if (to) return [extractEmail(to as string)].filter(Boolean);
  return [];
}

// email.bounced / email.complained: the deterministic source for the
// do-not-contact list, since nearly all outreach leaves through Resend.
async function handleDeliveryEvent(type: "email.bounced" | "email.complained", data: any) {
  const recipients = recipientsOf(data.to);
  const resendId: string | undefined = data.email_id ?? data.id;

  let prospectId: number | null = null;
  let emailRowId: number | null = null;
  if (resendId) {
    const [hit] = await db.select().from(schema.emails).where(eq(schema.emails.resendMessageId, resendId)).limit(1);
    if (hit) {
      prospectId = hit.prospectId;
      emailRowId = hit.id;
    }
  }

  const bounceType = String(data.bounce?.type ?? "").toLowerCase();
  // A complaint always suppresses. A bounce suppresses when Resend calls it
  // permanent, or when it doesn't say (fail toward not emailing again; the
  // suppression can be removed on /suppressions if it was a full mailbox).
  const permanent = type === "email.complained" || bounceType === "" || bounceType === "permanent" || bounceType === "hard";
  const reason = type === "email.complained" ? "complaint" : "bounce";
  const detail = [type, data.bounce?.subType, data.bounce?.message ? String(data.bounce.message).slice(0, 200) : null]
    .filter(Boolean)
    .join(" ");

  const suppressed: string[] = [];
  if (permanent) {
    for (const r of recipients) {
      const s = await addSuppression({ email: r, reason, source: "resend-webhook", note: detail, prospectId, emailId: emailRowId });
      if (s) suppressed.push(s.email);
    }
  }

  if (prospectId) {
    await db.insert(schema.events).values({
      type: "note",
      prospectId,
      emailId: emailRowId,
      metadata: {
        note:
          type === "email.complained"
            ? "recipient reported the email as spam; address suppressed"
            : permanent
              ? "hard bounce; address suppressed"
              : "soft bounce (transient); not suppressed",
        event: type,
        recipients,
        bounce: data.bounce ?? null,
        via: "resend-webhook",
      },
    });
  }

  return NextResponse.json({ ok: true, event: type, permanent, suppressed, prospectId });
}

export async function POST(req: NextRequest) {
  const raw = await req.text();
  const secret = await getSetting("RESEND_INBOUND_SECRET");
  if (!secret) {
    console.error("[resend-inbound] RESEND_INBOUND_SECRET is not set; refusing unauthenticated webhook");
    return NextResponse.json({ error: "webhook secret not configured" }, { status: 503 });
  }
  if (!verifySvix(raw, req.headers, secret)) {
    console.warn("[resend-inbound] signature verification failed; rejected");
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  let payload: any;
  try { payload = JSON.parse(raw); } catch { return NextResponse.json({ error: "invalid JSON" }, { status: 400 }); }
  const type = String(payload.type ?? "email.received");
  const data = payload.data ?? payload;

  if (type === "email.bounced" || type === "email.complained") return handleDeliveryEvent(type, data);
  if (type !== "email.received") return NextResponse.json({ ok: true, ignored: type });

  const fromAddr = extractEmail(data.from);
  const toAddrList = recipientsOf(data.to);
  const toAddr = toAddrList.join(", ");
  const subject = data.subject ?? "(no subject)";
  const internetMessageId: string | null = data.message_id ?? null;
  const inReplyTo: string | null = data.in_reply_to ?? null;
  const emailId: string | undefined = data.email_id ?? data.id;

  // Body and headers: always fetch the full message, the webhook has neither.
  let bodyText: string | null = data.text ?? null;
  let bodyHtml: string | null = data.html ?? null;
  let headers: HeaderMap = headersFrom(data.headers);
  if (emailId) {
    const apiKey = await getSetting("RESEND_API_KEY");
    if (apiKey) {
      const fetched = await fetchInbound(emailId, apiKey);
      bodyText = bodyText ?? fetched.text;
      bodyHtml = bodyHtml ?? fetched.html;
      headers = { ...headers, ...fetched.headers };
    }
  }

  const verdict = classifyInbound({ headers, fromAddr, subject, bodyText, bodyHtml });

  // 1. Try to match by in_reply_to / references → find the original outbound
  let prospectId: number | null = null;
  if (inReplyTo) {
    const [hit] = await db
      .select()
      .from(schema.emails)
      .where(or(eq(schema.emails.internetMessageId, inReplyTo), eq(schema.emails.resendMessageId, inReplyTo)))
      .limit(1);
    if (hit) prospectId = hit.prospectId;
  }

  // 2. Fall back: match by sender → prospect.contactEmail
  if (!prospectId && fromAddr) {
    const [hit] = await db
      .select()
      .from(schema.prospects)
      .where(eq(schema.prospects.contactEmail, fromAddr))
      .orderBy(desc(schema.prospects.updatedAt))
      .limit(1);
    if (hit) prospectId = hit.id;
  }

  if (!prospectId) {
    // Unmatched inbound. Known machine noise is dropped entirely; anything else
    // (a human writing in from an address we don't know) is forwarded to the
    // personal inbox so it is never lost. Either way no event is logged, so the
    // activity feed stays prospect-only. The webhook acks 200 so Resend doesn't retry.
    const NOISE_DOMAINS = ["rugbyunlocked.com", "recla.im", "lonsdalecommercials.co.uk", "builtbycorey.com", "comcomputing.im"];
    const FORWARD_TO = "coreymusa@outlook.com";
    const fromDomain = fromAddr.split("@")[1]?.toLowerCase() ?? "";
    const toLower = toAddr.toLowerCase();
    const isNoise =
      !fromAddr ||
      verdict.kind !== "human" || // bounces and auto-replies from unknown senders are never worth a forward
      NOISE_DOMAINS.includes(fromDomain) ||
      fromAddr.toLowerCase() === FORWARD_TO || // don't loop our own forward replies
      toLower.includes("dmarc@") || // aggregate reports are XML attachments we can't carry anyway
      // RFC 2606 reserved recipients only exist in demo data; their bounce and
      // retry events arrive here dressed as inbound mail and are pure noise
      /\.(invalid|test|example)(,|\s|$)/.test(toLower) || toLower.includes("@example.com");
    let forwarded = false;
    if (!isNoise) {
      try {
        const meta =
          `<p style="margin:0 0 12px;padding:8px 12px;background:#f4f1e8;border-left:3px solid #8a7a5c;font-size:13px">` +
          `Unmatched inbound to <b>${toAddr || "(unknown)"}</b> from <b>${fromAddr}</b>. Reply goes straight to the sender.</p>`;
        await resendSend({
          to: FORWARD_TO,
          replyTo: fromAddr,
          subject: `[inbound] ${subject} (from ${fromAddr})`,
          html: meta + (bodyHtml ?? textToHtml(bodyText ?? "(no body captured)")),
          text: bodyText ?? undefined,
        });
        forwarded = true;
      } catch (e) {
        console.error("[resend-inbound] unmatched-forward failed", e);
      }
    }
    return NextResponse.json({ ok: true, matched: false, forwarded, kind: verdict.kind, fromAddr, toAddr });
  }

  const [row] = await db
    .insert(schema.emails)
    .values({
      prospectId,
      direction: "inbound",
      subject,
      bodyText,
      bodyHtml,
      fromAddr,
      toAddr,
      internetMessageId,
      inboundKind: verdict.kind,
      sentAt: new Date(),
    })
    .returning();

  const applied = await applyInbound({
    emailId: row.id,
    prospectId,
    kind: verdict.kind,
    reason: verdict.reason,
    fromAddr,
    subject,
    via: "resend-inbound",
    extra: { provider: "resend", inReplyTo, emailId },
  });

  return NextResponse.json({ ok: true, matched: true, emailId: row.id, ...applied });
}
