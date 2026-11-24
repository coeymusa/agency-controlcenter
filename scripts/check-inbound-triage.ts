#!/usr/bin/env tsx
// Regression check for the inbound classifier (lib/inbound-triage.ts).
//   pnpm tsx scripts/check-inbound-triage.ts
// Needs DATABASE_URL in .env only because lib/db is imported transitively;
// nothing is queried.
import "dotenv/config";
import { classifyInbound } from "../lib/inbound-triage";

const cases: [string, Parameters<typeof classifyInbound>[0], string][] = [
  ["plain human reply", { fromAddr: "jo@acme.co.uk", subject: "Re: your site", bodyText: "Thanks Corey, can we chat Thursday?\n\n> On Mon Corey wrote:\n> unsubscribe link" }, "human"],
  ["auto-submitted header", { headers: { "auto-submitted": "auto-replied" }, fromAddr: "jo@acme.co.uk", subject: "Re: your site", bodyText: "Thanks" }, "auto_reply"],
  ["precedence bulk", { headers: { precedence: "bulk" }, fromAddr: "jo@acme.co.uk", subject: "Re: your site", bodyText: "Thanks" }, "auto_reply"],
  ["OOO subject", { fromAddr: "jo@acme.co.uk", subject: "Automatic reply: your site", bodyText: "I am away until 5 Oct" }, "auto_reply"],
  ["x-auto-response-suppress", { headers: { "x-auto-response-suppress": "All" }, fromAddr: "jo@acme.co.uk", subject: "Re:", bodyText: "hi" }, "auto_reply"],
  ["mailer-daemon", { fromAddr: "MAILER-DAEMON@mail.example.net", subject: "Undelivered Mail Returned to Sender", bodyText: "..." }, "bounce"],
  ["dsn content-type", { headers: { "content-type": "multipart/report; report-type=delivery-status; boundary=x" }, fromAddr: "postmaster@x.com", subject: "x", bodyText: "" }, "bounce"],
  ["bounce subject only", { fromAddr: "noreply@mx.example.com", subject: "Delivery Status Notification (Failure)", bodyText: "" }, "bounce"],
  ["explicit stop", { fromAddr: "jo@acme.co.uk", subject: "Re: your site", bodyText: "Please remove me from your list. Thanks." }, "stop"],
  ["stop: do not contact", { fromAddr: "jo@acme.co.uk", subject: "Re:", bodyText: "Do not contact us again." }, "stop"],
  ["stop: unsubscribe", { fromAddr: "jo@acme.co.uk", subject: "Re:", bodyText: "unsubscribe" }, "stop"],
  ["quoted unsubscribe only (ours)", { fromAddr: "jo@acme.co.uk", subject: "Re:", bodyText: "Sounds good!\n\n-----Original Message-----\nFrom: Corey\nTo unsubscribe reply STOP" }, "human"],
  ["html stop", { fromAddr: "jo@acme.co.uk", subject: "Re:", bodyHtml: "<div>please stop emailing me</div><blockquote>old</blockquote>" }, "stop"],
  ["not interested (human)", { fromAddr: "jo@acme.co.uk", subject: "Re:", bodyText: "Not interested at the moment, maybe next year." }, "human"],
  ["'do not reply' boilerplate", { fromAddr: "jo@acme.co.uk", subject: "Re:", bodyText: "Great, call me. Please do not reply to this email address, use my mobile." }, "human"],
];

let bad = 0;
for (const [name, input, want] of cases) {
  const v = classifyInbound(input);
  const ok = v.kind === want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${v.kind} (${v.reason})${ok ? "" : " want " + want}`);
}
console.log(bad ? `\n${bad} failing` : "\nall passing");
process.exit(bad ? 1 : 0);
