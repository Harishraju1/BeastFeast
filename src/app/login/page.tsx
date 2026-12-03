"use client";
import Image from "next/image";
import Link from "next/link";
import logo from "@/assets/brand/beast-feast-logo.webp";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { Camera, CheckCircle2, Eye, EyeOff, Loader2, X } from "lucide-react";
import { useApp } from "@/lib/store/app";
import { BACKEND_MODE, getBackend } from "@/lib/data";
import { Button } from "@/components/ui";
import { CAMPUS_PLACEHOLDER, COUNTRY_CODE, NIAT_ID_EXAMPLE, NIAT_ID_FORMAT, avatarFileError, campusError, mobileError, niatIdError, normalizeCampus, normalizeNiatId, toE164India } from "@/lib/validation";
import { NIAT_TAKEN_SIGNUP, passwordRuleError } from "@/lib/auth/niatAuth";

/**
 * Sign in and sign up — NIAT ID instead of email. The sign-up form keeps every field it had before (full name, mobile
 * number, NIAT Student ID, campus, password + confirmation, optional profile picture); only the email address and its
 * confirmation step are gone. The account is usable immediately. A forgotten password is reset by an administrator.
 */
type Fields = { name: string; phone: string; niatId: string; campus: string; password: string; confirm: string };
const EMPTY: Fields = { name: "", phone: "", niatId: "", campus: "", password: "", confirm: "" };
type Mode = "in" | "up";

function validate(f: Fields, mode: Mode): Partial<Record<keyof Fields, string>> {
  const e: Partial<Record<keyof Fields, string>> = {};
  const n = !f.niatId.trim() ? "Enter your NIAT ID." : niatIdError(f.niatId);
  if (n) e.niatId = n;
  if (mode === "in") {
    if (!f.password) e.password = "Enter your password.";
    return e;
  }
  if (f.name.trim().length < 2) e.name = "Enter your full name.";
  const m = mobileError(f.phone);
  if (m) e.phone = m;
  const c = campusError(f.campus);
  if (c) e.campus = c;
  const p = passwordRuleError(f.password);
  if (p) e.password = p;
  if (!p && f.password !== f.confirm) e.confirm = "The passwords do not match.";
  return e;
}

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
  const { user, ready, signIn, signUp, refreshUser } = useApp();
  const next = params.get("next") ?? "";
  const safeNext = next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/login") ? next : null;
  const [mode, setMode] = useState<Mode>(params.get("mode") === "signup" ? "up" : "in");
  const [f, setF] = useState<Fields>(EMPTY);
  const [touched, setTouched] = useState<Partial<Record<keyof Fields, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [niatTaken, setNiatTaken] = useState<boolean | null>(null);
  const [pic, setPic] = useState<File | null>(null);
  const [picUrl, setPicUrl] = useState<string | null>(null);
  const [picErr, setPicErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // already signed in: go straight on
  useEffect(() => {
    if (ready && user && !busy) router.replace(safeNext ?? (user.role === "student" ? "/" : "/admin"));
  }, [ready, user, router, safeNext, busy]);

  const errors = validate(f, mode);
  if (mode === "up" && niatTaken && !errors.niatId) errors.niatId = NIAT_TAKEN_SIGNUP;
  const show = (k: keyof Fields) => ((submitted || touched[k]) && errors[k]) || undefined;
  const set = (k: keyof Fields) => (e: React.ChangeEvent<HTMLInputElement>) => {
    let v = e.target.value;
    if (k === "niatId") v = v.toUpperCase().replace(/\s/g, "").slice(0, 11);
    if (k === "phone") v = v.replace(/[^\d\s-]/g, "").slice(0, 14);
    if (k === "campus") v = v.slice(0, 60);
    setF({ ...f, [k]: v });
    if (k === "niatId") setNiatTaken(null);
  };
  const setVal = (k: keyof Fields) => (v: string) => setF({ ...f, [k]: v });
  const blur = (k: keyof Fields) => () => setTouched((t) => ({ ...t, [k]: true }));

  // sign-up: say straight away when the NIAT ID is already registered
  useEffect(() => {
    if (mode !== "up" || niatIdError(f.niatId)) return;
    const id = normalizeNiatId(f.niatId);
    const t = setTimeout(() => {
      void getBackend()
        .then((b) => b.niatIdAvailable(id))
        .then((ok) => setNiatTaken(!ok))
        .catch(() => setNiatTaken(null));
    }, 400);
    return () => clearTimeout(t);
  }, [f.niatId, mode]);

  useEffect(() => () => void (picUrl && URL.revokeObjectURL(picUrl)), [picUrl]);

  async function choosePic(file: File | undefined) {
    setPicErr(null);
    if (!file) return;
    const e = await avatarFileError(file);
    if (e) return setPicErr(e);
    setPic(file);
    setPicUrl(URL.createObjectURL(file));
  }

  function switchMode(m: Mode) {
    setMode(m);
    setErr(null);
    setInfo(null);
    setSubmitted(false);
    setTouched({});
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return; // one request at a time (no double sign-ups)
    setSubmitted(true);
    setErr(null);
    setInfo(null);
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      if (mode === "in") {
        await signIn(normalizeNiatId(f.niatId), f.password);
      } else {
        await signUp({ name: f.name.trim(), phone: toE164India(f.phone), niatId: normalizeNiatId(f.niatId), campus: normalizeCampus(f.campus), password: f.password });
        if (pic) {
          try {
            await (await getBackend()).setAvatar(pic);
            await refreshUser();
          } catch (x) {
            setInfo(`Account created. Your picture wasn't saved (${(x as Error).message}) — add it from your profile.`);
            setTimeout(() => router.replace(safeNext ?? "/"), 2500);
            return;
          }
        }
      }
      const u = useApp.getState().user;
      router.replace(safeNext ?? (u && u.role !== "student" ? "/admin" : "/"));
    } catch (x) {
      const msg = (x as Error).message;
      setErr(msg);
      if (msg === NIAT_TAKEN_SIGNUP) setNiatTaken(true);
      if (mode === "in") setF((cur) => ({ ...cur, password: "" }));
    } finally {
      setBusy(false);
    }
  }

  const input = (k: keyof Fields) => `bf-input ${show(k) ? "!border-accent" : ""}`;

  return (
    <div className="bf-grid relative flex min-h-[calc(100vh-56px)] flex-col items-center justify-center gap-2 p-4">
      <Link href="/" aria-label="BEAST FEAST home">
        <Image src={logo} alt="BEAST FEAST — Robotics Club KKH" priority className="bf-rise h-auto w-[200px] sm:w-[260px] md:w-[300px]" sizes="300px" />
      </Link>
      <form onSubmit={submit} noValidate className="bf-panel bf-on-ivory bf-raised relative w-full max-w-md space-y-4 border-t-4 !border-t-accent p-5 sm:p-7" data-testid="login-form">
        <div>
          <div className="bf-label">BEAST FEAST · ROBOTICS CLUB KKH</div>
          <h1 className="font-display text-2xl font-bold">{mode === "in" ? "Enter the lab" : "Create your engineer account"}</h1>
          <p className="mt-1 text-xs text-muted">
            {BACKEND_MODE === "local"
              ? "Local mode: accounts and projects are stored in this browser only. The first account created on this device becomes its Super Admin."
              : mode === "up"
                ? "Your phone number and NIAT ID are visible only to you and the club administrators."
                : "Sign in with your NIAT ID and password. Your projects are saved to your account and available on any device."}
          </p>
        </div>

        {mode === "up" && (
          <FieldRow id="su-name" label="Full name" error={show("name")}>
            <input id="su-name" className={input("name")} value={f.name} onChange={set("name")} onBlur={blur("name")} autoComplete="name" maxLength={80} aria-invalid={!!show("name")} />
          </FieldRow>
        )}
        {mode === "up" && (
          <FieldRow id="su-phone" label="Mobile number" error={show("phone")} hint="10-digit Indian mobile number.">
            <div className="flex gap-2">
              <span className="bf-input flex !w-16 shrink-0 items-center justify-center font-mono" aria-label="Country code">{COUNTRY_CODE}</span>
              <input id="su-phone" className={`${input("phone")} min-w-0 flex-1 font-mono`} type="tel" inputMode="numeric" placeholder="9876543210" value={f.phone} onChange={set("phone")} onBlur={blur("phone")} autoComplete="tel-national" aria-invalid={!!show("phone")} />
            </div>
          </FieldRow>
        )}
        <FieldRow id="li-niat" label={mode === "up" ? "NIAT Student ID" : "NIAT ID"} error={show("niatId") ?? (mode === "up" && niatTaken ? errors.niatId : undefined)} hint={`For example ${mode === "up" ? NIAT_ID_FORMAT : NIAT_ID_EXAMPLE}`}>
          <div className="relative">
            <input
              id="li-niat"
              className={`${input("niatId")} font-mono uppercase tracking-wider`}
              placeholder={NIAT_ID_EXAMPLE}
              value={f.niatId}
              onChange={set("niatId")}
              onBlur={blur("niatId")}
              autoComplete={mode === "in" ? "username" : "off"}
              autoCapitalize="characters"
              spellCheck={false}
              aria-invalid={!!show("niatId")}
            />
            {mode === "up" && niatTaken === false && !errors.niatId && <CheckCircle2 size={16} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#2f7a46]" aria-label="NIAT ID available" />}
          </div>
        </FieldRow>
        {mode === "up" && (
          <FieldRow id="su-campus" label="Campus / College Name" error={show("campus")}>
            <input id="su-campus" className={input("campus")} placeholder={CAMPUS_PLACEHOLDER} value={f.campus} onChange={set("campus")} onBlur={blur("campus")} autoComplete="organization" maxLength={60} aria-invalid={!!show("campus")} aria-required="true" />
          </FieldRow>
        )}
        <FieldRow id="li-pw" label="Password" error={show("password")} hint={mode === "up" ? "At least 8 characters with letters and a number." : undefined}>
          <PasswordInput id="li-pw" value={f.password} onChange={setVal("password")} onBlur={blur("password")} invalid={!!show("password")} autoComplete={mode === "in" ? "current-password" : "new-password"} />
        </FieldRow>
        {mode === "up" && (
          <>
            <FieldRow id="su-pw2" label="Confirm password" error={show("confirm")}>
              <PasswordInput id="su-pw2" value={f.confirm} onChange={setVal("confirm")} onBlur={blur("confirm")} invalid={!!show("confirm")} autoComplete="new-password" />
            </FieldRow>
            <div className="space-y-1">
              <span className="bf-label block">Profile picture (optional)</span>
              <div className="flex items-center gap-3">
                <span className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full border border-line2 bg-panel2">
                  {/* eslint-disable-next-line @next/next/no-img-element -- local preview (blob URL) */}
                  {picUrl ? <img src={picUrl} alt="Selected profile picture" className="h-full w-full object-cover" /> : <Camera size={20} className="text-dim" />}
                </span>
                <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" id="su-pic" onChange={(e) => void choosePic(e.target.files?.[0])} />
                <label htmlFor="su-pic" className="cursor-pointer rounded-md border border-line2 px-3 py-1.5 text-sm hover:border-accent">{pic ? "Change" : "Choose picture"}</label>
                {pic && (
                  <button type="button" className="inline-flex items-center gap-1 text-xs text-muted hover:text-accent-ink" onClick={() => { setPic(null); setPicUrl(null); if (fileRef.current) fileRef.current.value = ""; }}>
                    <X size={12} /> Remove
                  </button>
                )}
              </div>
              {picErr ? <p role="alert" className="text-xs font-medium text-accent-ink">{picErr}</p> : <p className="text-[11px] text-dim">JPEG, PNG or WebP, up to 5 MB.</p>}
            </div>
          </>
        )}
        {err && <div role="alert" className="rounded border border-accent/50 bg-accent/10 px-3 py-2 text-sm text-accent-ink" data-testid="login-error">{err}</div>}
        {info && <div role="status" className="rounded border border-[#2f7a46]/40 bg-[#2f7a46]/10 px-3 py-2 text-sm text-[#215c34]">{info}</div>}
        <Button variant="primary" size="lg" className="w-full" disabled={busy} data-testid="login-submit">
          {busy ? <><Loader2 size={16} className="mr-2 animate-spin" /> {mode === "in" ? "Signing in…" : "Creating account…"}</> : mode === "in" ? "SIGN IN" : "CREATE ACCOUNT"}
        </Button>
        {mode === "in" && <p className="text-center text-xs text-muted">Forgot your password? Please contact the club administrator.</p>}
        <button type="button" className="w-full text-center text-sm text-brand hover:underline" onClick={() => switchMode(mode === "in" ? "up" : "in")} data-testid="mode-switch">
          {mode === "in" ? "New here? Create an account" : "Already have an account? Sign in"}
        </button>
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
