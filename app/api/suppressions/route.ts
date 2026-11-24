import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireBearer } from "@/lib/auth";
import { addSuppression, listSuppressions, removeSuppression, SUPPRESSION_REASONS } from "@/lib/suppressions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The do-not-contact list, for the CLI and for Claude.
//   GET     → every suppression, newest first
//   POST    { email, reason?, note? } → add (reason defaults to manual)
//   DELETE  { email } → remove

export async function GET(req: NextRequest) {
  const auth = requireBearer(req);
  if (auth) return auth;
  return NextResponse.json({ suppressions: await listSuppressions() });
}

const addSchema = z.object({
  email: z.string().min(3),
  reason: z.enum(SUPPRESSION_REASONS).optional(),
  note: z.string().max(500).optional().nullable(),
});

export async function POST(req: NextRequest) {
  const auth = requireBearer(req);
  if (auth) return auth;
  const parsed = addSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid", issues: parsed.error.issues }, { status: 400 });
  }
  const r = await addSuppression({
    email: parsed.data.email,
    reason: parsed.data.reason ?? "manual",
    source: "api",
    note: parsed.data.note ?? null,
  });
  if (!r) return NextResponse.json({ error: "not an email address" }, { status: 400 });
  return NextResponse.json({ ok: true, ...r });
}

export async function DELETE(req: NextRequest) {
  const auth = requireBearer(req);
  if (auth) return auth;
  const parsed = z.object({ email: z.string().min(3) }).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "email required" }, { status: 400 });
  const removed = await removeSuppression(parsed.data.email);
  return NextResponse.json({ ok: true, removed });
}
