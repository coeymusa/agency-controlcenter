"use server";
import { revalidatePath } from "next/cache";
import { addSuppression, removeSuppression } from "@/lib/suppressions";

export async function addSuppressionAction(email: string, note: string) {
  const r = await addSuppression({ email, reason: "manual", source: "ui", note: note.trim() || null });
  revalidatePath("/suppressions");
  revalidatePath("/followups");
  if (!r) return { ok: false as const, error: "That is not an email address." };
  return { ok: true as const, added: r.added, email: r.email };
}

export async function removeSuppressionAction(email: string) {
  const removed = await removeSuppression(email);
  revalidatePath("/suppressions");
  revalidatePath("/followups");
  return { ok: removed };
}
