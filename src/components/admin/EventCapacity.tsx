"use client";
/**
 * EVENT CAPACITY & PLATFORM HEALTH (admin dashboard tab).
 * Every figure is measured: database counts and statistics from admin_monitoring_event_capacity() (migration
 * 0019, admins only), request timings reported by the server routes and by students' browsers, and simulator
 * heartbeats. Where a figure has no data yet, it says so instead of showing a made-up number.
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { BACKEND_MODE, getBackend } from "@/lib/data";
import { Badge, Button, Panel, Stat } from "@/components/ui";

interface RouteRow { source: string; route: string; requests: number; errors: number; http_429: number; avg_ms: number | null; max_ms: number; p50_ms: number | null; p95_ms: number | null; p99_ms: number | null }
interface Report {
  from: string; to: string; report_ms: number;
  students: { registered: number; accounts_total: number; registered_in_window: number; confirmed_in_window: number; pending_verification: number; signed_in_in_window: number };
  auth_events: Record<string, number>;
  logins: { ok: number; failed: number; rate_limited: number; reports: number };
  signups_direct: { ok: number; failed: number; rate_limited: number };
  email: { by_status: Record<string, number>; backlog: number; oldest_waiting_s: number | null; delay_p50_s: number | null; delay_p95_s: number | null; by_provider_24h: Record<string, number>; recent_errors: { at: string; kind: string; status: string; attempts: number; provider: string | null; error: string }[]; supabase_mailer_sent: number };
  api: { requests: number; errors: number; http_429: number; avg_ms: number | null; p50_ms: number | null; p95_ms: number | null; p99_ms: number | null; routes: RouteRow[]; browser_reports: number };
  rate_limits: { db_limited_windows: number; db_rejected_requests: number; by_bucket: Record<string, number> };
  simulator: { active_now: number; sessions_in_window: number; students_in_window: number; errors_in_window: number; fps_avg: number | null; fps_p10: number | null; heap_mb_avg: number | null };
  projects: { saves_reported: number; save_errors: number; projects_updated: number };
  database: { connections: number; active_connections: number; max_connections: number; longest_active_query_s: number; cache_hit_ratio: number | null; deadlocks: number; db_size_bytes: number };
}

const WINDOWS = [{ h: 1, label: "1 hour" }, { h: 6, label: "6 hours" }, { h: 24, label: "24 hours" }, { h: 168, label: "7 days" }];
const n = (v: number | null | undefined, d = 0) => (v == null ? "—" : Number(v).toLocaleString("en-IN", { maximumFractionDigits: d }));
const ms = (v: number | null | undefined) => (v == null ? "—" : `≤ ${n(v)} ms`);
const secs = (v: number | null | undefined) => (v == null ? "—" : v < 90 ? `${n(v, 1)} s` : `${n(v / 60, 1)} min`);
const pct = (a: number, b: number) => (b > 0 ? `${n((a / b) * 100, 1)} %` : "—");

export function EventCapacity() {
  const [hours, setHours] = useState(24);
  const [rep, setRep] = useState<Report | null>(null);
  const [rtt, setRtt] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(true);

  const load = useCallback(async () => {
    const be = (await getBackend()) as unknown as { monitoringRpc?: <T>(f: string, a: Record<string, unknown>) => Promise<T> };
    setBusy(true);
    try {
      if (!be.monitoringRpc) throw new Error("This report needs the cloud database.");
      const t0 = performance.now();
      const r = await be.monitoringRpc<Report>("admin_monitoring_event_capacity", { p_hours: hours });
      setRtt(Math.round(performance.now() - t0));
      setRep(r);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [hours]);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const t = auto ? setInterval(() => void load(), 30_000) : null;
    return () => {
      clearTimeout(first);
      if (t) clearInterval(t);
    };
  }, [auto, load]);

  if (BACKEND_MODE !== "supabase") return <Panel title="Event capacity & platform health"><p className="text-sm text-muted">This report needs cloud mode (Supabase). In local mode all data stays in this browser.</p></Panel>;

  const ev = (k: string) => rep?.auth_events[k] ?? 0;
  const n429 = (rep?.api.http_429 ?? 0) + (rep?.rate_limits.db_rejected_requests ?? 0);

  return (
    <div className="space-y-4" data-testid="event-capacity">
      <Panel
        title="EVENT CAPACITY & PLATFORM HEALTH"
        actions={
          <>
            <select className="bf-input !w-auto !py-1 text-xs" value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="Time window">
              {WINDOWS.map((w) => <option key={w.h} value={w.h}>Last {w.label}</option>)}
            </select>
            <label className="flex items-center gap-1 text-xs text-muted"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> auto 30 s</label>
            <Button size="sm" onClick={() => void load()} disabled={busy}><RefreshCw size={12} className={busy ? "animate-spin" : ""} /> Refresh</Button>
          </>
        }
      >
        <p className="text-xs text-muted">Measured figures only. Logins, saves and request timings come from students&apos; browsers (sent every 5 minutes); the rest from the database itself. Accounts are created by administrators (no public sign-up, no email).</p>
        {err && <p role="alert" className="mt-2 flex items-center gap-1 text-sm text-accent-ink"><AlertTriangle size={14} /> {err}</p>}
        {rep && <p className="mt-1 text-[11px] text-dim">Report built in {n(rep.report_ms)} ms · database round trip {n(rtt)} ms · {new Date(rep.to).toLocaleTimeString("en-IN")}</p>}
      </Panel>

      {rep && (
        <>
          <Panel title="Accounts & sign-in">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Stat label="Registered students" value={n(rep.students.registered)} sub={`${n(rep.students.accounts_total)} accounts in total`} />
              <Stat label="Accounts created" value={n(rep.students.registered_in_window)} tone="ok" sub="in this window, by administrators" />
              <Stat label="Not yet activated" value={n(rep.students.pending_verification)} sub="activate them in User Management" />
              <Stat label="Successful logins" value={n(rep.logins.ok)} tone="ok" sub={`${n(rep.students.signed_in_in_window)} accounts signed in`} />
              <Stat label="Failed logins" value={n(rep.logins.failed)} tone={rep.logins.failed ? "accent" : "text"} sub={`success rate ${pct(rep.logins.ok, rep.logins.ok + rep.logins.failed + rep.logins.rate_limited)}`} />
              <Stat label="Logins refused (429)" value={n(rep.logins.rate_limited)} tone={rep.logins.rate_limited ? "accent" : "text"} sub="repeated wrong passwords" />
            </div>
          </Panel>

          <Panel title="API requests & latency">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
              <Stat label="API requests" value={n(rep.api.requests)} sub={`${n(rep.api.browser_reports)} browser reports`} />
              <Stat label="Errors" value={n(rep.api.errors)} tone={rep.api.errors ? "accent" : "text"} sub={pct(rep.api.errors, rep.api.requests)} />
              <Stat label="HTTP 429" value={n(n429)} tone={n429 ? "accent" : "text"} sub={`${n(rep.rate_limits.db_rejected_requests)} refused by database limits`} />
              <Stat label="Latency p50 / p95" value={`${ms(rep.api.p50_ms)}`} sub={`p95 ${ms(rep.api.p95_ms)} · p99 ${ms(rep.api.p99_ms)}`} />
              <Stat label="Average" value={rep.api.avg_ms == null ? "—" : `${n(rep.api.avg_ms)} ms`} />
            </div>
            <p className="mt-2 text-[11px] text-dim">Percentiles are histogram buckets (≤ 50, 100, 200, 400, 800, 1600, 3200 ms), so they are upper bounds.</p>
            {rep.api.routes.length > 0 && (
              <table className="mt-2 w-full text-left text-xs">
                <thead className="text-dim"><tr><th className="py-1">Source</th><th>Kind</th><th>Requests</th><th>Errors</th><th>429</th><th>p50</th><th>p95</th><th>p99</th><th>Max</th></tr></thead>
                <tbody>{rep.api.routes.map((r) => <tr key={`${r.source}-${r.route}`} className="border-t border-line"><td className="py-1">{r.source}</td><td>{r.route}</td><td>{n(r.requests)}</td><td>{n(r.errors)}</td><td>{n(r.http_429)}</td><td>{ms(r.p50_ms)}</td><td>{ms(r.p95_ms)}</td><td>{ms(r.p99_ms)}</td><td>{n(r.max_ms)} ms</td></tr>)}</tbody>
              </table>
            )}
            {Object.keys(rep.rate_limits.by_bucket).length > 0 && <p className="mt-2 text-xs text-muted">Refused by limit: {Object.entries(rep.rate_limits.by_bucket).map(([k, v]) => `${k} ${n(v)}`).join(" · ")}</p>}
          </Panel>

          <div className="grid gap-4 lg:grid-cols-3">
            <Panel title="Database health">
              <div className="grid grid-cols-2 gap-4">
                <Stat label="Connections" value={`${n(rep.database.connections)} / ${n(rep.database.max_connections)}`} sub={`${n(rep.database.active_connections)} active`} />
                <Stat label="Round trip" value={rtt == null ? "—" : `${n(rtt)} ms`} sub={`report query ${n(rep.report_ms)} ms`} />
                <Stat label="Cache hit" value={rep.database.cache_hit_ratio == null ? "—" : `${n(rep.database.cache_hit_ratio * 100, 2)} %`} sub={`${n(rep.database.deadlocks)} deadlocks`} />
                <Stat label="Longest query" value={`${n(rep.database.longest_active_query_s, 1)} s`} sub={`size ${n(rep.database.db_size_bytes / 1048576, 0)} MB`} />
              </div>
            </Panel>
            <Panel title="Simulator">
              <div className="grid grid-cols-2 gap-4">
                <Stat label="Active now" value={n(rep.simulator.active_now)} tone="brand" sub={`${n(rep.simulator.students_in_window)} students in window`} />
                <Stat label="Frame rate" value={rep.simulator.fps_avg == null ? "—" : `${n(rep.simulator.fps_avg, 1)} fps`} sub={`slowest 10 %: ${rep.simulator.fps_p10 == null ? "—" : `${n(rep.simulator.fps_p10, 1)} fps`}`} />
                <Stat label="Simulator errors" value={n(rep.simulator.errors_in_window)} tone={rep.simulator.errors_in_window ? "accent" : "text"} sub={`${n(rep.simulator.sessions_in_window)} sessions`} />
                <Stat label="Browser memory" value={rep.simulator.heap_mb_avg == null ? "—" : `${n(rep.simulator.heap_mb_avg)} MB`} sub="Chrome only" />
              </div>
            </Panel>
            <Panel title="Projects">
              <div className="grid grid-cols-2 gap-4">
                <Stat label="Project saves" value={n(rep.projects.saves_reported)} sub="reported by browsers" />
                <Stat label="Save errors" value={n(rep.projects.save_errors)} tone={rep.projects.save_errors ? "accent" : "text"} />
                <Stat label="Projects updated" value={n(rep.projects.projects_updated)} sub="in the database" />
              </div>
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
