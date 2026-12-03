"use client";
/**
 * SMTP EMAIL MONITORING (admin dashboard tab).
 * Figures come from admin_smtp_monitoring() (migration 0020, admins only) and from the live connection test.
 * "Accepted" means our SMTP server took the email (a 250 reply). SMTP gives no inbox-delivery receipt, so this page
 * never calls an email "delivered"; bounces arrive later as mail in the sender's inbox and are not tracked here.
 * No passwords, links or full addresses are shown.
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, PlugZap, RefreshCw, Send } from "lucide-react";
import { BACKEND_MODE, getBackend } from "@/lib/data";
import { Badge, Button, Panel, Stat } from "@/components/ui";

interface Check { at: string; ok: boolean; stage: "connection" | "auth" | "ok"; ms: number | null; detail: string | null }
interface Report {
  from: string; to: string;
  last_check: Check | null; last_connection_ok: string | null; last_auth_ok: string | null;
  accepted: number; accepted_24h: number; accepted_1h: number;
  pending: number; retry_scheduled: number; processing: number; failed: number; rejected: number; skipped: number; retries: number;
  backlog: number; oldest_waiting_s: number | null;
  errors_by_category: Record<string, number>;
  latency_ms: { p50: number | null; p95: number | null; max: number | null } | null;
  queue_delay_s: { p50: number | null; p95: number | null } | null;
  last_success: { at: string; kind: string; response: string | null; ms: number | null } | null;
  last_failure: { at: string | null; kind: string; status: string; category: string | null; error: string } | null;
  recent_errors: { at: string | null; kind: string; status: string; attempts: number; category: string | null; error: string; to: string }[];
  hourly: { hour: string; accepted: number; failed: number }[];
  supabase_mailer_sent: number;
}
interface Config { mode: "supabase" | "memory" | "not_configured"; providers: { name: string; perDay: number; perMinute: number }[]; missing: string[] }
interface Probe extends Check { host: string | null; port: number | null }

const WINDOWS = [{ h: 1, label: "1 hour" }, { h: 24, label: "24 hours" }, { h: 168, label: "7 days" }];
const n = (v: number | null | undefined, d = 0) => (v == null ? "—" : Number(v).toLocaleString("en-IN", { maximumFractionDigits: d }));
const secs = (v: number | null | undefined) => (v == null ? "—" : v < 90 ? `${n(v, 1)} s` : v < 5400 ? `${n(v / 60, 1)} min` : `${n(v / 3600, 1)} h`);
const when = (s: string | null | undefined) => (s ? new Date(s).toLocaleString("en-IN", { dateStyle: "short", timeStyle: "medium" }) : "never");
const CATEGORY: Record<string, string> = { connection: "Connection", auth: "Login (auth)", quota: "Sending limit", rejected: "Rejected", temporary: "Temporary", skipped: "Not needed" };

export function SmtpMonitoring() {
  const [hours, setHours] = useState(24);
  const [rep, setRep] = useState<Report | null>(null);
  const [cfg, setCfg] = useState<Config | null>(null);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const be = (await getBackend()) as unknown as { monitoringRpc?: <T>(f: string, a: Record<string, unknown>) => Promise<T> };
    setBusy(true);
    try {
      if (!be.monitoringRpc) throw new Error("This report needs the cloud database.");
      setRep(await be.monitoringRpc<Report>("admin_smtp_monitoring", { p_hours: hours }));
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
    try {
      const res = await fetch("/api/admin/email-queue", { cache: "no-store" });
      if (res.ok) setCfg((await res.json()) as Config);
    } catch {
      /* the database report still shows */
    }
  }, [hours]);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const t = setInterval(() => void load(), 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [load]);

  async function testConnection() {
    setMsg("Connecting to the SMTP server…");
    try {
      const res = await fetch("/api/admin/email-queue?action=test", { method: "POST" });
      const j = (await res.json()) as Probe & { error?: string };
      if (!res.ok) throw new Error(j.error ?? "Test failed.");
      setProbe(j);
      setMsg(null);
      void load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }
  async function runQueue() {
    setMsg("Working the queue…");
    try {
      const res = await fetch("/api/admin/email-queue", { method: "POST" });
      const j = (await res.json()) as { claimed?: number; sent?: number; retried?: number; failed?: number; skipped?: number; halted?: string | null; quotaExhausted?: boolean; error?: string };
      setMsg(res.ok ? `Claimed ${j.claimed}: accepted by SMTP ${j.sent}, retry scheduled ${j.retried}, failed ${j.failed}, not needed ${j.skipped ?? 0}${j.halted ? ` — stopped: SMTP ${j.halted} problem` : ""}${j.quotaExhausted ? " — at the SMTP sending limit" : ""}.` : (j.error ?? "Queue run failed."));
      void load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  if (BACKEND_MODE !== "supabase") return <Panel title="SMTP email monitoring"><p className="text-sm text-muted">This report needs cloud mode (Supabase).</p></Panel>;

  const check: Check | null = probe ?? rep?.last_check ?? null;
  const smtp = cfg?.providers.find((p) => p.name === "smtp");
  const connTone = !check ? "dim" : check.stage === "connection" ? "bad" : "ok";
  const authTone = !check ? "dim" : check.ok ? "ok" : check.stage === "auth" ? "bad" : "dim";
  const left24 = smtp && rep ? Math.max(0, smtp.perDay - rep.accepted_24h) : null;

  return (
    <div className="space-y-4" data-testid="smtp-monitoring">
      <Panel
        title="SMTP EMAIL MONITORING"
        actions={
          <>
            <select className="bf-input !w-auto !py-1 text-xs" value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="Time window">
              {WINDOWS.map((w) => <option key={w.h} value={w.h}>Last {w.label}</option>)}
            </select>
            <Button size="sm" variant="secondary" onClick={() => void testConnection()}><PlugZap size={12} /> Test SMTP connection</Button>
            <Button size="sm" variant="secondary" onClick={() => void runQueue()}><Send size={12} /> Process queue now</Button>
            <Button size="sm" onClick={() => void load()} disabled={busy}><RefreshCw size={12} className={busy ? "animate-spin" : ""} /> Refresh</Button>
          </>
        }
      >
        <p className="text-xs text-muted">
          <strong>Accepted</strong> = our SMTP server replied 250 and took the email. That is not proof it reached the inbox: SMTP has no delivery receipt, and bounces come back later as mail to the sender address. <strong>Rejected</strong> = the server refused that recipient. <strong>Failed</strong> = gave up after all retries (dead letter).
        </p>
        {err && <p role="alert" className="mt-2 flex items-center gap-1 text-sm text-accent-ink"><AlertTriangle size={14} /> {err}</p>}
        {msg && <p className="mt-2 text-xs text-muted">{msg}</p>}
      </Panel>

      <Panel title="Server health">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          Connection: <Badge tone={connTone}>{!check ? "not tested yet" : check.stage === "connection" ? "FAILED" : "OK (TLS)"}</Badge>
          Login: <Badge tone={authTone}>{!check ? "not tested yet" : check.ok ? "OK" : check.stage === "auth" ? "FAILED" : "unknown"}</Badge>
          {probe?.host && <Badge tone="brand">{probe.host}:{probe.port}</Badge>}
          {cfg && (cfg.mode === "supabase" ? <Badge tone="ok">server queue active</Badge> : <Badge tone="warn">server queue off — Supabase Auth sends directly</Badge>)}
          {smtp && <Badge tone="dim">limit {n(smtp.perDay)}/day · {n(smtp.perMinute)}/min</Badge>}
        </div>
        {check && <p className="mt-2 text-xs text-muted">Last check {when(check.at ?? new Date().toISOString())}{check.ms != null ? ` · ${n(check.ms)} ms` : ""}{check.detail ? ` · ${check.detail}` : ""}</p>}
        {rep && <p className="mt-1 text-xs text-dim">Last successful connection: {when(rep.last_connection_ok)} · last successful login: {when(rep.last_auth_ok)}</p>}
        {cfg && cfg.missing.length > 0 && <p className="mt-1 text-xs text-warn">Missing server settings: {cfg.missing.join(", ")}.</p>}
      </Panel>

      {rep && (
        <>
          <Panel title="Queue">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Stat label="Accepted by SMTP" value={n(rep.accepted)} sub={`${n(rep.accepted_1h)} in the last hour · ${n(rep.accepted_24h)} in 24 h`} tone="ok" />
              <Stat label="Delivered to inbox" value="not available" sub="SMTP does not report inbox delivery" />
              <Stat label="Pending" value={n(rep.pending)} sub={`${n(rep.processing)} sending now`} />
              <Stat label="Retry scheduled" value={n(rep.retry_scheduled)} sub={`${n(rep.retries)} retries in this window`} />
              <Stat label="Failed (dead letter)" value={n(rep.failed)} sub={`${n(rep.rejected)} rejected by the server`} tone={rep.failed ? "accent" : "text"} />
              <Stat label="Queue backlog" value={n(rep.backlog)} sub={`oldest waiting ${secs(rep.oldest_waiting_s)}`} />
              <Stat label="Sending latency (SMTP reply)" value={rep.latency_ms?.p50 != null ? `${n(rep.latency_ms.p50)} ms` : "—"} sub={`p95 ${n(rep.latency_ms?.p95)} ms · max ${n(rep.latency_ms?.max)} ms`} />
              <Stat label="Queue delay (sign-up → accepted)" value={secs(rep.queue_delay_s?.p50)} sub={`p95 ${secs(rep.queue_delay_s?.p95)}`} />
            </div>
            {left24 != null && <p className="mt-3 text-xs text-muted">SMTP capacity left in the rolling 24 h: <strong>{n(left24)}</strong> of {n(smtp!.perDay)}. Emails over the limit wait in the queue and get a fresh link when they are sent.</p>}
            <p className="mt-1 text-xs text-dim">Emails Supabase Auth sent itself in this window (not through the queue): {n(rep.supabase_mailer_sent)}. Bounced: not tracked (check the sender mailbox for bounce messages); not needed (already confirmed): {n(rep.skipped)}.</p>
          </Panel>

          <Panel title="Last results">
            <div className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <div className="bf-label">Last successful email</div>
                {rep.last_success ? <p>{when(rep.last_success.at)} · {rep.last_success.kind} · {n(rep.last_success.ms)} ms<br /><span className="text-xs text-muted">{rep.last_success.response ?? ""}</span></p> : <p className="text-muted">none yet</p>}
              </div>
              <div>
                <div className="bf-label">Last failed email</div>
                {rep.last_failure ? <p>{when(rep.last_failure.at)} · {rep.last_failure.kind} · {CATEGORY[rep.last_failure.category ?? ""] ?? rep.last_failure.category ?? "—"} · {rep.last_failure.status}<br /><span className="text-xs text-muted">{rep.last_failure.error}</span></p> : <p className="text-muted">none</p>}
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {Object.entries(rep.errors_by_category).map(([k, v]) => <Badge key={k} tone={k === "rejected" || k === "auth" ? "bad" : "warn"}>{CATEGORY[k] ?? k}: {n(v)}</Badge>)}
              {Object.keys(rep.errors_by_category).length === 0 && <span className="text-xs text-muted">No SMTP errors in this window.</span>}
            </div>
          </Panel>

          {rep.recent_errors.length > 0 && (
            <Panel title="SMTP response errors">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-dim"><tr><th className="py-1 pr-3">When</th><th className="pr-3">To</th><th className="pr-3">Kind</th><th className="pr-3">Type</th><th className="pr-3">State</th><th className="pr-3">Attempts</th><th>Server reply</th></tr></thead>
                  <tbody>
                    {rep.recent_errors.map((e, i) => (
                      <tr key={i} className="border-t border-line align-top">
                        <td className="py-1 pr-3 whitespace-nowrap">{when(e.at)}</td><td className="pr-3">{e.to}</td><td className="pr-3">{e.kind}</td>
                        <td className="pr-3">{CATEGORY[e.category ?? ""] ?? e.category ?? "—"}</td><td className="pr-3">{e.status === "queued" ? "retry scheduled" : e.status}</td>
                        <td className="pr-3">{e.attempts}</td><td className="break-all">{e.error}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}

          {rep.hourly.length > 0 && (
            <Panel title="Accepted per hour (last 48 h)">
              <div className="flex items-end gap-1" style={{ height: 80 }} aria-label="Emails accepted per hour">
                {(() => {
                  const max = Math.max(1, ...rep.hourly.map((h) => h.accepted + h.failed));
                  return rep.hourly.map((h) => (
                    <div key={h.hour} title={`${when(h.hour)}: ${h.accepted} accepted, ${h.failed} failed`} className="flex flex-1 flex-col justify-end" style={{ height: "100%", maxWidth: 18 }}>
                      {h.failed > 0 && <div className="bg-accent" style={{ height: `${(h.failed / max) * 100}%` }} />}
                      <div className="bg-[#2f7a46]" style={{ height: `${(h.accepted / max) * 100}%`, minHeight: h.accepted ? 2 : 0 }} />
                    </div>
                  ));
                })()}
              </div>
            </Panel>
          )}
        </>
      )}
    </div>
  );
}
