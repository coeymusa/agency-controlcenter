"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { addSuppressionAction, removeSuppressionAction } from "./actions";

export function AddSuppressionForm() {
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setMsg(null);
        start(async () => {
          const r = await addSuppressionAction(email, note);
          if (!r.ok) {
            setMsg(r.error);
            return;
          }
          setMsg(r.added ? `${r.email} added.` : `${r.email} was already on the list.`);
          setEmail("");
          setNote("");
          router.refresh();
        });
      }}
      style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
    >
      <input
        type="email"
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="address to never email again"
        style={{ minWidth: 260 }}
      />
      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="why (optional)"
        style={{ minWidth: 220 }}
      />
      <button type="submit" disabled={pending || !email}>
        {pending ? "adding…" : "add"}
      </button>
      {msg && <span className="dim" style={{ fontSize: 12 }}>{msg}</span>}
    </form>
  );
}

export function RemoveSuppressionButton({ email }: { email: string }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <button
      type="button"
      disabled={pending}
      className="link"
      style={{ fontSize: 11, background: "none", border: 0, padding: 0, cursor: "pointer" }}
      onClick={() =>
        start(async () => {
          await removeSuppressionAction(email);
          router.refresh();
        })
      }
    >
      {pending ? "removing…" : "remove"}
    </button>
  );
}
