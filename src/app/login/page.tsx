"use client";
import Image from "next/image";
import Link from "next/link";
import logo from "@/assets/brand/beast-feast-logo.webp";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { useApp } from "@/lib/store/app";
import { BACKEND_MODE, getBackend } from "@/lib/data";
import { Button } from "@/components/ui";
import { CAMPUS_PLACEHOLDER, NIAT_ID_EXAMPLE, campusError, niatIdError, normalizeCampus, normalizeNiatId } from "@/lib/validation";
import { passwordRuleError } from "@/lib/auth/niatAuth";

/**
 * The only public way in: NIAT ID + password. Accounts are created by the club's administrators (Admin → User
 * Management); a forgotten password is reset by an administrator. Local mode (no server) additionally lets the very
 * first person on a browser set it up as its Super Admin.
 */

function FieldRow({ id, label, error, hint, children }: { id: string; label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="bf-label block">{label}</label>
      {children}
      {error ? <p id={`${id}-err`} role="alert" className="text-xs font-medium text-accent-ink">{error}</p> : hint ? <p id={`${id}-hint`} className="text-[11px] text-dim">{hint}</p> : null}
    </div>
  );
}

function PasswordInput({ id, value, onChange, onBlur, invalid, autoComplete }: { id: string; value: string; onChange: (v: string) => void; onBlur?: () => void; invalid?: boolean; autoComplete: string }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input id={id} className={`bf-input pr-10 ${invalid ? "!border-accent" : ""}`} type={visible ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} autoComplete={autoComplete} aria-invalid={invalid} maxLength={72} />
      <button type="button" onClick={() => setVisible((v) => !v)} className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1.5 text-muted hover:text-text" aria-label={visible ? "Hide password" : "Show password"} aria-pressed={visible} data-testid={`${id}-toggle`}>
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}

function LoginInner() {
  const params = useSearchParams();
  const router = useRouter();
  const { user, ready, signIn, setupDevice } = useApp();
  const next = params.get("next") ?? "";
  const safeNext = next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/login") ? next : null;

  const [niat, setNiat] = useState("");
  const [password, setPassword] = useState("");
  const [touched, setTouched] = useState<{ niat?: boolean; password?: boolean }>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // local mode only: the first account on this browser
  const [setup, setSetup] = useState(false);
  const [name, setName] = useState("");
  const [campus, setCampus] = useState("");
  const [confirm, setConfirm] = useState("");

  useEffect(() => {
    if (BACKEND_MODE !== "local") return;
    void getBackend().then((b) => b.needsSetup()).then((v) => setSetup(v));
  }, []);

  // already signed in: go straight on
  useEffect(() => {
    if (ready && user) router.replace(safeNext ?? (user.role === "student" ? "/" : "/admin"));
  }, [ready, user, router, safeNext]);

  const niatErr = !niat.trim() ? "Enter your NIAT ID." : niatIdError(niat);
  const pwErr = !password ? "Enter your password." : setup ? passwordRuleError(password) : null;
  const errors = {
    niat: niatErr,
    password: pwErr,
    name: setup && name.trim().length < 2 ? "Enter your full name." : null,
    campus: setup ? campusError(campus) : null,
    confirm: setup && !pwErr && password !== confirm ? "The passwords do not match." : null,
  };
  const show = (k: keyof typeof errors) => ((submitted || (k === "niat" && touched.niat) || (k === "password" && touched.password)) && errors[k]) || undefined;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return; // one request at a time
    setSubmitted(true);
    setErr(null);
    if (Object.values(errors).some(Boolean)) return;
    setBusy(true);
    try {
      if (setup) await setupDevice({ name: name.trim(), niatId: normalizeNiatId(niat), campus: normalizeCampus(campus), password });
      else await signIn(normalizeNiatId(niat), password);
      const u = useApp.getState().user;
      router.replace(safeNext ?? (u && u.role !== "student" ? "/admin" : "/"));
    } catch (x) {
      setErr((x as Error).message);
      setPassword("");
      setConfirm("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bf-grid relative flex min-h-[calc(100vh-56px)] flex-col items-center justify-center gap-2 p-4">
      <Link href="/" aria-label="BEAST FEAST home">
        <Image src={logo} alt="BEAST FEAST — Robotics Club KKH" priority className="bf-rise h-auto w-[200px] sm:w-[260px] md:w-[300px]" sizes="300px" />
      </Link>
      <form onSubmit={submit} noValidate className="bf-panel bf-on-ivory bf-raised relative w-full max-w-md space-y-4 border-t-4 !border-t-accent p-5 sm:p-7" data-testid="login-form">
        <div>
          <div className="bf-label">BEAST FEAST · ROBOTICS CLUB KKH</div>
          <h1 className="font-display text-2xl font-bold">{setup ? "Set up this device" : "Enter the lab"}</h1>
          <p className="mt-1 text-xs text-muted">
            {setup
              ? "Local mode: nothing is stored on a server. This first account becomes this browser's Super Admin; it then creates the other accounts."
              : "Sign in with your NIAT ID and password."}
          </p>
        </div>
        {setup && (
          <FieldRow id="li-name" label="Full name" error={show("name")}>
            <input id="li-name" className={`bf-input ${show("name") ? "!border-accent" : ""}`} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={80} />
          </FieldRow>
        )}
        <FieldRow id="li-niat" label="NIAT ID" error={show("niat")} hint={`For example ${NIAT_ID_EXAMPLE}`}>
          <input
            id="li-niat"
            className={`bf-input font-mono uppercase tracking-wider ${show("niat") ? "!border-accent" : ""}`}
            placeholder={NIAT_ID_EXAMPLE}
            value={niat}
            onChange={(e) => setNiat(e.target.value.toUpperCase().replace(/\s/g, "").slice(0, 11))}
            onBlur={() => setTouched((t) => ({ ...t, niat: true }))}
            autoComplete="username"
            autoCapitalize="characters"
            spellCheck={false}
            inputMode="text"
            aria-invalid={!!show("niat")}
            aria-describedby={show("niat") ? "li-niat-err" : "li-niat-hint"}
            autoFocus
          />
        </FieldRow>
        {setup && (
          <FieldRow id="li-campus" label="Campus / College Name" error={show("campus")}>
            <input id="li-campus" className={`bf-input ${show("campus") ? "!border-accent" : ""}`} placeholder={CAMPUS_PLACEHOLDER} value={campus} onChange={(e) => setCampus(e.target.value.slice(0, 60))} maxLength={60} />
          </FieldRow>
        )}
        <FieldRow id="li-pw" label="Password" error={show("password")} hint={setup ? "At least 8 characters with letters and a number." : undefined}>
          <PasswordInput id="li-pw" value={password} onChange={setPassword} onBlur={() => setTouched((t) => ({ ...t, password: true }))} invalid={!!show("password")} autoComplete={setup ? "new-password" : "current-password"} />
        </FieldRow>
        {setup && (
          <FieldRow id="li-pw2" label="Confirm password" error={show("confirm")}>
            <PasswordInput id="li-pw2" value={confirm} onChange={setConfirm} invalid={!!show("confirm")} autoComplete="new-password" />
          </FieldRow>
        )}
        {err && <div role="alert" className="rounded border border-accent/50 bg-accent/10 px-3 py-2 text-sm text-accent-ink" data-testid="login-error">{err}</div>}
        <Button variant="primary" size="lg" className="w-full" disabled={busy} data-testid="login-submit">
          {busy ? <><Loader2 size={16} className="mr-2 animate-spin" /> {setup ? "Setting up…" : "Signing in…"}</> : setup ? "SET UP AND SIGN IN" : "SIGN IN"}
        </Button>
        {!setup && <p className="text-center text-xs text-muted">Forgot your password or need an account? Please contact the club administrator.</p>}
      </form>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginInner />
    </Suspense>
  );
}
