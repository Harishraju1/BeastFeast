"use client";
/**
 * Landing page for the links in BEAST FEAST emails (/auth/confirm?token_hash=…&type=signup|magiclink|recovery).
 * The one-time link is redeemed only when the student presses the button: some mail filters open every link in
 * an email automatically, and redeeming on page load would let them use the link up before the student does.
 */
import Image from "next/image";
import Link from "next/link";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import logo from "@/assets/brand/beast-feast-logo.webp";
import { BACKEND_MODE, getBackend } from "@/lib/data";
import { useApp } from "@/lib/store/app";
import { Button } from "@/components/ui";

type LinkType = "signup" | "magiclink" | "recovery";
const TYPES: LinkType[] = ["signup", "magiclink", "recovery"];

function ConfirmInner() {
  const params = useSearchParams();
  const router = useRouter();
  const { refreshUser } = useApp();
  const tokenHash = params.get("token_hash") ?? "";
  const type = params.get("type") as LinkType | null;
  const valid = Boolean(tokenHash) && type !== null && TYPES.includes(type);
  const recovery = type === "recovery";
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function confirm() {
    if (!valid || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const be = await getBackend();
      if (!be.verifyEmailLink) throw new Error("Email links work only with cloud accounts.");
      await be.verifyEmailLink(tokenHash, type!);
      setDone(true);
      if (recovery) router.replace("/reset-password");
      else {
        await refreshUser();
        router.replace("/?welcome=1");
      }
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bf-grid relative flex min-h-[calc(100vh-56px)] flex-col items-center justify-center gap-2 p-4">
      <Link href="/" aria-label="BEAST FEAST home">
        <Image src={logo} alt="BEAST FEAST — Robotics Club KKH" priority className="h-auto w-[220px] sm:w-[260px]" sizes="260px" />
      </Link>
      <div className="bf-panel bf-on-ivory bf-raised w-full max-w-md space-y-4 border-t-4 !border-t-accent p-5 sm:p-7">
        <div>
          <div className="bf-label">BEAST FEAST · ROBOTICS CLUB KKH</div>
          <h1 className="font-display text-2xl font-bold">{recovery ? "Reset your password" : "Confirm your email"}</h1>
          <p className="mt-1 text-sm text-muted">
            {!valid
              ? "This link is incomplete. Open the newest email from BEAST FEAST, or request a new link from the sign-in page."
              : recovery
                ? "Press the button to continue to choosing a new password."
                : "Press the button to confirm your email and sign in on this device."}
          </p>
        </div>
        {err && <div role="alert" className="rounded border border-accent/50 bg-accent/10 px-3 py-2 text-sm text-accent-ink">{err}</div>}
        {done && <div role="status" className="rounded border border-[#2f7a46]/40 bg-[#2f7a46]/10 px-3 py-2 text-sm text-[#215c34]">{recovery ? "Link accepted. Opening the password form…" : "Email confirmed! Opening the lab…"}</div>}
        {valid && BACKEND_MODE === "supabase" ? (
          <Button variant="primary" size="lg" className="w-full" disabled={busy || done} onClick={() => void confirm()} data-testid="confirm-email">
            {busy ? "Checking…" : recovery ? "CONTINUE" : "CONFIRM MY EMAIL"}
          </Button>
        ) : null}
        <Link href="/login" className="block text-center text-sm text-brand hover:underline">Back to sign in</Link>
      </div>
    </div>
  );
}

export default function ConfirmPage() {
  return (
    <Suspense>
      <ConfirmInner />
    </Suspense>
  );
}
