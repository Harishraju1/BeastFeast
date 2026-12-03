"use client";
import { useEffect, useState } from "react";
import { CheckCircle2, Eye, EyeOff, Loader2, UserPlus, XCircle } from "lucide-react";
import { getBackend } from "@/lib/data";
import { useApp } from "@/lib/store/app";
import { isSuperAdmin } from "@/lib/roles";
import { Button, Field, Panel } from "@/components/ui";
import { CAMPUS_PLACEHOLDER, NIAT_ID_EXAMPLE, campusError, niatIdError, normalizeCampus, normalizeNiatId } from "@/lib/validation";
import { passwordRuleError } from "@/lib/auth/niatAuth";

/** A readable initial password: 4 letters + 4 digits from the browser's secure random generator (no look-alikes). */
function suggestPassword(): string {
  const L = "abcdefghjkmnpqrstuvwxyz";
  const r = crypto.getRandomValues(new Uint32Array(8));
  return Array.from(r.slice(0, 4), (v) => L[v % L.length]).join("") + Array.from(r.slice(4), (v) => String(v % 10)).join("");
}

/**
 * Admin → User Management → Create account. The server (/api/admin/accounts) re-checks the caller's role, the NIAT ID
 * format and that the ID is free; the database's unique index is the final guard. No email is involved.
 */
export function CreateAccount({ onCreated }: { onCreated: () => void }) {
  const { user, toast } = useApp();
  const [niat, setNiat] = useState("");
  const [name, setName] = useState("");
  const [campus, setCampus] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [role, setRole] = useState<"student" | "admin">("student");
  const [available, setAvailable] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<{ niat: string; password: string } | null>(null);

  const id = normalizeNiatId(niat);
  const niatErr = niat ? niatIdError(niat) : null;
  // live "is this ID free?" check once the ID is well-formed
  useEffect(() => {
    if (!niat || niatIdError(niat)) return;
    let live = true;
    const t = setTimeout(() => {
      void getBackend()
        .then((b) => b.adminNiatAvailable(normalizeNiatId(niat)))
        .then((v) => live && setAvailable(v))
        .catch(() => live && setAvailable(null));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [niat]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setErr(null);
    const problem = niatIdError(niat) ?? (name.trim().length < 2 ? "Enter the student's full name." : null) ?? campusError(campus) ?? passwordRuleError(password);
    if (problem) return setErr(problem);
    if (available === false) return setErr("This NIAT ID is already registered. Please contact the administrator.");
    setBusy(true);
    try {
      const r = await (await getBackend()).adminCreateAccount({ niatId: id, name: name.trim(), campus: normalizeCampus(campus), password, role });
      setDone({ niat: id, password });
      toast("success", r.message);
      setNiat("");
      setName("");
      setCampus("");
      setPassword("");
      setRole("student");
      setAvailable(null);
      onCreated();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Create account">
      <form onSubmit={create} noValidate className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1.2fr_1.2fr_1fr_auto_auto] lg:items-end" data-testid="create-account">
        <Field label="NIAT ID">
          <div className="relative">
            <input className={`bf-input font-mono uppercase ${niatErr || available === false ? "!border-accent" : ""}`} placeholder={NIAT_ID_EXAMPLE} value={niat} onChange={(e) => { setNiat(e.target.value.toUpperCase().replace(/\s/g, "").slice(0, 11)); setAvailable(null); }} autoComplete="off" spellCheck={false} aria-label="NIAT ID" />
            {available === true && !niatErr && <CheckCircle2 size={15} className="absolute right-2 top-1/2 -translate-y-1/2 text-ok" aria-label="NIAT ID is free" />}
            {available === false && <XCircle size={15} className="absolute right-2 top-1/2 -translate-y-1/2 text-accent-ink" aria-label="NIAT ID already registered" />}
          </div>
        </Field>
        <Field label="Full name"><input className="bf-input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoComplete="off" /></Field>
        <Field label="Campus / College Name"><input className="bf-input" placeholder={CAMPUS_PLACEHOLDER} value={campus} maxLength={60} onChange={(e) => setCampus(e.target.value)} autoComplete="off" /></Field>
        <Field label="Initial password">
          <div className="flex gap-1">
            <div className="relative flex-1">
              <input className="bf-input pr-8 font-mono" type={showPw ? "text" : "password"} value={password} maxLength={72} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" aria-label="Initial password" />
              <button type="button" className="absolute right-1 top-1/2 -translate-y-1/2 p-1 text-muted" onClick={() => setShowPw((v) => !v)} aria-label={showPw ? "Hide password" : "Show password"}>{showPw ? <EyeOff size={14} /> : <Eye size={14} />}</button>
            </div>
            <Button type="button" size="sm" onClick={() => { setPassword(suggestPassword()); setShowPw(true); }} title="Suggest a password">Suggest</Button>
          </div>
        </Field>
        <Field label="Role">
          <select className="bf-input" value={role} onChange={(e) => setRole(e.target.value as "student" | "admin")} disabled={!isSuperAdmin(user?.role)} aria-label="Role">
            <option value="student">Student</option>
            {isSuperAdmin(user?.role) && <option value="admin">Admin</option>}
          </select>
        </Field>
        <Button type="submit" variant="primary" disabled={busy} data-testid="create-account-submit">{busy ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />} Create</Button>
      </form>
      {niatErr && <p role="alert" className="mt-2 text-xs text-accent-ink">{niatErr}</p>}
      {available === false && !niatErr && <p role="alert" className="mt-2 text-xs text-accent-ink">This NIAT ID is already registered. Please contact the administrator.</p>}
      {err && <p role="alert" className="mt-2 text-sm text-accent-ink" data-testid="create-account-error">{err}</p>}
      {done && (
        <div className="mt-3 rounded border border-ok/40 bg-ok/10 px-3 py-2 text-sm" role="status">
          Account ready. Give the student their sign-in details in person: NIAT ID <span className="font-mono font-semibold">{done.niat}</span>, password <span className="font-mono font-semibold">{done.password}</span>. This password is shown only now.
          <button type="button" className="ml-2 text-xs text-muted underline" onClick={() => setDone(null)}>Hide</button>
        </div>
      )}
    </Panel>
  );
}
