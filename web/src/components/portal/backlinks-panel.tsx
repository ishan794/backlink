"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { Alert, Badge, Card, CardBody, CardHeader, EmptyState, Table, TBody, TD, TH, THead, TR, type Tone } from "@/components/console/ui";
import { Button, Field, Modal, inputClass } from "@/components/console/interactive";
import { useLanguage } from "@/context/LanguageContext";

/**
 * Backlink distribution panel. Every figure and row comes from the marketing
 * engine's /backlinks API; when the engine is unreachable the error is shown,
 * never placeholder data. Credentials are write-only: the API returns hints.
 */

const BASE = "/api/admin/marketing/backlinks";
const ZONE = "Asia/Colombo";

interface Summary {
  scheduler?: { enabled: boolean; stopped: boolean; heartbeat: number; jobs: { name: string; outcome: string }[] };
  mode: "test" | "live"; credential_key_configured: boolean;
  shared_identity: { configured: boolean; username?: string };
  network: { mode: string; proxy_server: string | null; expected_ip: string | null; note: string; last_check: { observed_ip: string | null; ok: number; error: string | null; created_at: string } | null };
  sites: { total: number; enabled: number; verified: number; unreachable: number; cloudflare: number; automated: number };
  logins: { success: number; failed: number; needs_human: number; untested: number };
  content: { generated: number; pending_approval: number; approved: number };
  publications: { published: number; pending: number; needs_attention: number; failed: number; dry_runs: number };
  links: { live: number; lost: number; unverifiable: number; not_found: number; dofollow: number; nofollow: number };
}
interface Site {
  id: number; name: string; url: string; domain: string; login_url: string | null; registration_url: string | null; category: string | null; priority: string | null;
  relevance: string | null; account_email: string | null; account_status: string; backlink_availability: string; link_rel: string; link_rel_verified: boolean;
  cloudflare_status: string; challenge_status: string; login_status: string; publishing_capability: string; automation_policy: string; requires_approval: boolean;
  enabled: boolean; last_verified_at: string | null; last_error: string | null; has_credential: boolean; uses_shared_identity: boolean; session_status: string | null; live_links: number;
  auto_register: boolean; register_config: Record<string, unknown> | null;
}
interface Content { id: number; site_id: number; site_name: string; domain: string; kind: string; title: string; description: string; anchor_text: string; target_url: string; status: string; approved_by: string | null; created_at: string }
interface Publication { id: number; site_name: string; domain: string; content_title: string; mode: string; status: string; attempt_count: number; live_url: string | null; artifact_path: string | null; last_error: string | null; updated_at: string }
interface Link { id: number; site_name: string; page_url: string; status: string; classification: string | null; rel: string | null; anchor_text: string | null; last_checked_at: string | null; last_error: string | null }
/** Engine responses rendered in toasts; shapes vary per action and are read defensively. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
interface Activity { id: number; entity_type: string; entity_id: string; action: string; actor: string; payload_json: string | null; created_at: string }

async function call<T = unknown>(path: string, init?: { method?: string; body?: unknown }): Promise<{ ok: boolean; data?: T; error?: string }> {
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: init?.method ?? "GET",
      headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
    });
    const json = await res.json().catch(() => ({}));
    const ok = res.ok && json.success !== false;
    return { ok, data: json.data, error: ok ? undefined : json.error || `Request failed (HTTP ${res.status}).` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Network error." };
  }
}

const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, dateStyle: "medium", timeStyle: "short" });
const when = (v: string | null | undefined) => {
  if (!v) return "—";
  const d = new Date(/[zZ]|[+-]\d{2}:\d{2}$/.test(v) ? v : v.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? "—" : fmt.format(d);
};

const TONE: Record<string, Tone> = {
  success: "green", ok: "green", LIVE: "green", PUBLISHED: "green", APPROVED: "green", dofollow: "green", protected: "yellow",
  failed: "red", error: "red", blocked: "red", FAILED: "red", FAILED_VERIFICATION: "red", LOST: "red", REJECTED: "red",
  NOT_FOUND: "gray", needs_human: "yellow", reauth_required: "yellow", NEEDS_HUMAN: "yellow", NEEDS_REVIEW: "yellow", PENDING_APPROVAL: "yellow", UNVERIFIABLE: "yellow", nofollow: "gray", redirect: "gray",
  QUEUED: "primary", RETRY: "primary", PUBLISHING: "primary", AWAITING_MANUAL: "purple", SUBMITTED_PENDING_REVIEW: "purple", DRY_RUN: "purple",
};
const StatusBadge = ({ value }: { value: string | null | undefined }) => <Badge tone={TONE[value || ""] || "gray"}>{value || "—"}</Badge>;

function Metric({ label, value, tone }: { label: string; value: number | string; tone?: string }) {
  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-800">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</div>
      <div className={`mt-1 text-xl font-semibold ${tone || "text-slate-900 dark:text-white"}`}>{value}</div>
    </div>
  );
}

function Section({ title, description, actions, children }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return <Card><CardHeader title={title} description={description} actions={actions} /><CardBody className="p-0">{children}</CardBody></Card>;
}

export function BacklinksPanel({ notify }: { notify: (m: string, t?: "ok" | "bad") => void }) {
  const { t: tr } = useLanguage();
  const [summary, setSummary] = useState<Summary | null>(null);
  const [sites, setSites] = useState<Site[] | null>(null);
  const [content, setContent] = useState<Content[]>([]);
  const [pubs, setPubs] = useState<Publication[]>([]);
  const [links, setLinks] = useState<Link[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [credSite, setCredSite] = useState<Site | "shared" | null>(null);
  const [policySite, setPolicySite] = useState<Site | null>(null);
  const [urlFor, setUrlFor] = useState<Publication | null>(null);
  const [trackFor, setTrackFor] = useState<Site | null>(null);
  const [adding, setAdding] = useState(false);
  const [regSite, setRegSite] = useState<Site | null>(null);
  const [filter, setFilter] = useState("");

  const [version, setVersion] = useState(0);
  const load = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    let live = true;
    (async () => {
      const [s, si, c, p, l, a] = await Promise.all([
        call<Summary>("/summary"), call<Site[]>("/sites"), call<Content[]>("/content"), call<Publication[]>("/publications"), call<Link[]>("/links"), call<Activity[]>("/activity?limit=60"),
      ]);
      if (!live) return;
      setError([s, si, c, p, l, a].find((r) => !r.ok)?.error || null);
      if (s.ok) setSummary(s.data!);
      if (si.ok) setSites(si.data!);
      if (c.ok) setContent(c.data!);
      if (p.ok) setPubs(p.data!);
      if (l.ok) setLinks(l.data!);
      if (a.ok) setActivity(a.data!);
    })();
    return () => { live = false; };
  }, [version]);

  /** Run one action, report the engine's own message, then reload real state. */
  const act = async (key: string, path: string, body: unknown = {}, okMessage?: (d: Loose) => string) => {
    setBusy(key);
    const res = await call<Loose>(path, { method: "POST", body });
    setBusy(null);
    if (res.ok) notify(okMessage ? okMessage(res.data ?? {}) : tr("Done."));
    else notify(res.error || tr("Request failed."), "bad");
    load();
    return res;
  };

  const importCsv = async (file: File) => {
    setBusy("import");
    const res = await call<{ created: number; updated: number; skipped: unknown[] }>("/sites/import", { method: "POST", body: { csv: await file.text() } });
    setBusy(null);
    notify(res.ok ? `${tr("Imported")}: ${res.data!.created} ${tr("new")}, ${res.data!.updated} ${tr("updated")}, ${res.data!.skipped.length} ${tr("skipped")}` : res.error!, res.ok ? "ok" : "bad");
    load();
  };

  const probeBatch = async () => {
    // Small batches keep each request inside the admin proxy's time limit.
    const targets = (sites || []).filter((s) => s.enabled && !s.last_verified_at).slice(0, 5);
    if (!targets.length) { notify(tr("Every enabled site has been checked. Use Probe on a row to check again.")); return; }
    setBusy("probe-batch");
    for (const s of targets) await call(`/sites/${s.id}/probe`, { method: "POST", body: {} });
    setBusy(null);
    notify(`${tr("Checked")} ${targets.length} ${tr("sites")}.`);
    load();
  };

  const shown = (sites || []).filter((s) => !filter || `${s.name} ${s.domain} ${s.category}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="space-y-5">
      {error && <Alert tone="error" title={tr("Backlink engine unavailable")}>{error}</Alert>}

      {summary && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={summary.mode === "live" ? "red" : "purple"}>{summary.mode === "live" ? tr("LIVE publishing") : tr("TEST mode — nothing is submitted")}</Badge>
            <Badge tone={summary.credential_key_configured ? "green" : "red"}>{summary.credential_key_configured ? tr("Credential vault ready") : tr("BACKLINK_CREDENTIAL_KEY missing")}</Badge>
            <Badge tone={summary.network.last_check?.ok ? "green" : summary.network.last_check ? "red" : "gray"}>
              {tr("Egress")}: {summary.network.last_check?.observed_ip || tr("not checked")}{summary.network.expected_ip ? ` / ${tr("expected")} ${summary.network.expected_ip}` : ""}
            </Badge>
            <Badge tone={summary.shared_identity.configured ? "green" : "gray"}>{tr("Shared identity")}: {summary.shared_identity.configured ? summary.shared_identity.username : tr("not set")}</Badge>
            <span className="ml-auto flex gap-2">
              <Button size="sm" variant="secondary" busy={busy === "egress"} onClick={() => act("egress", "/network/check", {}, (d) => d.ok ? `${tr("Egress OK")}: ${d.observed_ip}` : `${tr("Egress problem")}: ${d.error}`)}>{tr("Check egress IP")}</Button>
              <Button size="sm" variant="secondary" onClick={() => setCredSite("shared")}>{tr("Set shared identity")}</Button>
              <Button size="sm" variant="ghost" onClick={() => void load()}><RefreshCw className="size-4" />{tr("Refresh")}</Button>
            </span>
          </div>
          {summary.scheduler && (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span>{tr("Scheduler")}: {summary.scheduler.stopped ? tr("Paused") : summary.scheduler.enabled ? tr("Enabled") : tr("Disabled")}</span>
              {summary.scheduler.heartbeat > 0 && <span>{tr("Last heartbeat")}: {new Date(summary.scheduler.heartbeat).toLocaleString()}</span>}
              {summary.scheduler.jobs.filter(job => job.outcome === "failed").map(job =>
                <Badge key={job.name} tone="red">{job.name} {tr("failed")}</Badge>)}
              <Button size="sm" variant="secondary" busy={busy === "scheduler"}
                onClick={() => act("scheduler", summary.scheduler?.stopped ? "/scheduler/resume" : "/scheduler/stop")}>
                {summary.scheduler.stopped ? tr("Resume automation") : tr("Emergency stop")}
              </Button>
            </div>
          )}
          {summary.network.last_check?.error && <Alert tone="warning" title={tr("Egress check")}>{summary.network.last_check.error}</Alert>}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
            <Metric label={tr("Sites")} value={summary.sites.total} />
            <Metric label={tr("Verified")} value={summary.sites.verified} tone="text-green-600" />
            <Metric label={tr("Logins OK")} value={summary.logins.success} tone="text-green-600" />
            <Metric label={tr("Login failed")} value={summary.logins.failed} tone="text-red-600" />
            <Metric label={tr("Needs human")} value={summary.logins.needs_human} tone="text-yellow-600" />
            <Metric label={tr("Cloudflare")} value={summary.sites.cloudflare} />
            <Metric label={tr("Content")} value={summary.content.generated} />
            <Metric label={tr("Published")} value={summary.publications.published} tone="text-green-600" />
            <Metric label={tr("Pending")} value={summary.publications.pending + summary.publications.needs_attention} tone="text-yellow-600" />
            <Metric label={tr("Failed")} value={summary.publications.failed} tone="text-red-600" />
            <Metric label={tr("Live links")} value={`${summary.links.live} (${summary.links.dofollow} DF / ${summary.links.nofollow} NF)`} tone="text-green-600" />
            <Metric label={tr("Lost links")} value={summary.links.lost} tone="text-red-600" />
          </div>
        </>
      )}

      <Section title={tr("Websites")} description={tr("Probe checks availability, Cloudflare and CAPTCHA. Security checks are never bypassed: the site is marked “needs human” and an authorised person signs in through a visible browser.")}
        actions={<>
          <input aria-label={tr("Filter")} placeholder={tr("Filter…")} value={filter} onChange={(e) => setFilter(e.target.value)} className={`${inputClass} !min-h-9 w-40`} />
          <label className="cursor-pointer"><span className="sr-only">{tr("Import CSV")}</span>
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void importCsv(f); e.target.value = ""; }} />
            <span className="inline-flex h-9 items-center rounded-lg border border-slate-200 px-3 text-[13px] font-semibold dark:border-slate-700">{busy === "import" ? tr("Importing…") : tr("Import CSV")}</span>
          </label>
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>{tr("Add website")}</Button>
          <Button size="sm" busy={busy === "probe-batch"} onClick={() => void probeBatch()}>{tr("Probe next 5")}</Button>
          <Button size="sm" variant="secondary" busy={busy === "accounts"} onClick={() => act("accounts", "/accounts/run", { limit: 3 }, (d) => d.results.length
            ? d.results.map((r: Loose) => `${r.domain}: ${r.status}`).join(" · ")
            : tr("No site with a credential is waiting to be signed in."))}>{tr("Auto sign-in next 3")}</Button>
        </>}>
        {sites === null ? null : sites.length === 0 ? (
          <EmptyState title={tr("No websites yet")} description={tr("Import the researched backlink opportunity CSV to start.")} />
        ) : (
          <Table>
            <THead><TH>{tr("Website")}</TH><TH>{tr("Category")}</TH><TH>{tr("Link")}</TH><TH>{tr("Security")}</TH><TH>{tr("Login")}</TH><TH>{tr("Publishing")}</TH><TH>{tr("Verified")}</TH><TH align="right">{tr("Actions")}</TH></THead>
            <TBody>
              {shown.map((s) => (
                <TR key={s.id}>
                  <TD strong>
                    <div>{s.priority ? <span className="mr-1 text-xs text-slate-400">[{s.priority}]</span> : null}{s.name}</div>
                    <a href={s.registration_url || s.url} target="_blank" rel="noreferrer noopener" className="text-xs text-blue-600 hover:underline">{s.domain}</a>
                    {s.last_error ? <div className="mt-1 max-w-xs text-xs text-red-600" title={s.last_error}>{s.last_error.slice(0, 120)}</div> : null}
                  </TD>
                  <TD>{s.category || "—"}</TD>
                  <TD><StatusBadge value={s.link_rel} />{s.link_rel_verified ? <span className="ml-1 text-xs text-green-600">✓</span> : null}{s.live_links ? <div className="text-xs">{s.live_links} {tr("live")}</div> : null}</TD>
                  <TD><div><StatusBadge value={s.cloudflare_status} /></div>{s.challenge_status !== "none" && s.challenge_status !== "unknown" ? <div className="mt-1"><Badge tone="yellow">{s.challenge_status}</Badge></div> : null}</TD>
                  <TD><StatusBadge value={s.login_status} />{s.account_status !== "none" ? <div className="mt-1"><Badge tone="gray">{s.account_status}</Badge></div> : null}<div className="text-xs text-slate-500">{s.has_credential ? (s.uses_shared_identity ? tr("shared identity") : s.account_email || tr("own credential")) : tr("no credential")}</div></TD>
                  <TD><Badge tone={s.automation_policy === "manual" ? "gray" : "primary"}>{s.publishing_capability}</Badge></TD>
                  <TD className="whitespace-nowrap text-xs">{when(s.last_verified_at)}</TD>
                  <TD align="right">
                    <div className="flex flex-wrap justify-end gap-1">
                      <Button size="xs" variant="secondary" busy={busy === `probe-${s.id}`} onClick={() => act(`probe-${s.id}`, `/sites/${s.id}/probe`, {}, (d) => `${s.domain}: ${d.outcome} — ${d.reason}`)}>{tr("Probe")}</Button>
                      <Button size="xs" variant="secondary" onClick={() => setCredSite(s)}>{tr("Credential")}</Button>
                      <Button size="xs" variant="secondary" disabled={!s.has_credential || !s.login_url && !s.registration_url} busy={busy === `login-${s.id}`}
                        onClick={() => act(`login-${s.id}`, `/sites/${s.id}/test-login`, {}, (d) => `${s.domain}: ${d.outcome}${d.detail ? ` — ${d.detail}` : ""}`)}>{tr("Test login")}</Button>
                      <Button size="xs" variant="soft" disabled={!s.has_credential} busy={busy === `ens-${s.id}`}
                        onClick={() => act(`ens-${s.id}`, `/sites/${s.id}/ensure-account`, {}, (d) => `${s.domain}: ${d.status} — ${d.next}`)}>{tr("Auto sign-in")}</Button>
                      {(s.login_status === "needs_human" || s.login_status === "reauth_required" || s.challenge_status !== "none") && (
                        <Button size="xs" variant="soft" onClick={() => act(`human-${s.id}`, `/sites/${s.id}/human-session`, { timeout_minutes: 10 }, (d) => d.note)}>{tr("Human sign-in")}</Button>
                      )}
                      <Button size="xs" variant="secondary" busy={busy === `gen-${s.id}`} onClick={() => act(`gen-${s.id}`, `/sites/${s.id}/generate`, { kind: "company_profile" }, () => tr("Content generated; review it below."))}>{tr("Profile copy")}</Button>
                      <Button size="xs" variant="secondary" busy={busy === `genT-${s.id}`} onClick={() => act(`genT-${s.id}`, `/sites/${s.id}/generate`, { kind: "tender_promo" }, () => tr("Tender promotion generated; review it below."))}>{tr("Tender promo")}</Button>
                      <Button size="xs" variant="ghost" onClick={() => setPolicySite(s)}>{tr("Automation")}</Button>
                      <Button size="xs" variant="ghost" onClick={() => setRegSite(s)}>{tr("Registration")}{s.auto_register ? " ✓" : ""}</Button>
                      <Button size="xs" variant="ghost" onClick={() => setTrackFor(s)}>{tr("Track URL")}</Button>
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Section>

      <Section title={tr("Content queue")} description={tr("Each item is written for one site and checked against every other site's text to avoid duplicates. Approve, run the final verification, then publish (test mode fills or prepares without submitting).")}>
        {content.length === 0 ? <EmptyState title={tr("No content yet")} description={tr("Use “Profile copy” or “Tender promo” on a website row.")} /> : (
          <Table>
            <THead><TH>{tr("Site")}</TH><TH>{tr("Content")}</TH><TH>{tr("Status")}</TH><TH align="right">{tr("Actions")}</TH></THead>
            <TBody>
              {content.map((c) => (
                <TR key={c.id}>
                  <TD strong>{c.site_name}<div className="text-xs text-slate-500">{c.kind}</div></TD>
                  <TD><div className="font-medium text-slate-900 dark:text-white">{c.title}</div><p className="mt-1 max-w-xl whitespace-pre-line text-xs">{c.description}</p>
                    <div className="mt-1 text-xs text-slate-500">{tr("Anchor")}: “{c.anchor_text}” → <span className="break-all">{c.target_url}</span></div></TD>
                  <TD><StatusBadge value={c.status} />{c.approved_by ? <div className="text-xs text-slate-500">{c.approved_by}</div> : null}</TD>
                  <TD align="right">
                    <div className="flex flex-wrap justify-end gap-1">
                      {c.status === "PENDING_APPROVAL" && <>
                        <Button size="xs" onClick={() => act(`ap-${c.id}`, `/content/${c.id}/approve`)}>{tr("Approve")}</Button>
                        <Button size="xs" variant="danger" onClick={() => act(`rj-${c.id}`, `/content/${c.id}/reject`)}>{tr("Reject")}</Button>
                      </>}
                      {c.status === "APPROVED" && <>
                        <Button size="xs" variant="secondary" busy={busy === `vf-${c.id}`} onClick={() => act(`vf-${c.id}`, `/content/${c.id}/verify`, { mode: "test" }, (d) => d.ok ? tr("All checks passed.") : `${tr("Blocked")}: ${d.checks.filter((x: Loose) => !x.ok).map((x: Loose) => `${x.name} — ${x.detail}`).join("; ")}`)}>{tr("Verify")}</Button>
                        <Button size="xs" variant="soft" onClick={() => act(`pt-${c.id}`, `/content/${c.id}/publish`, { mode: "test" }, () => tr("Queued in test mode. Run the worker."))}>{tr("Queue test")}</Button>
                        {summary?.mode === "live" && <Button size="xs" variant="danger" onClick={() => act(`pl-${c.id}`, `/content/${c.id}/publish`, { mode: "live" }, () => tr("Queued for live publishing."))}>{tr("Queue live")}</Button>}
                      </>}
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Section>

      <Section title={tr("Publications")} description={tr("Restart-safe queue: one submission per site and content, limited retries, and anything that may already have been submitted waits for a person to check.")}
        actions={<Button size="sm" busy={busy === "worker"} onClick={() => act("worker", "/worker/run", { limit: 5 }, (d) => d.skipped || `${tr("Processed")} ${d.processed}: ${d.published} ${tr("published")}, ${d.dry_run} ${tr("dry runs")}, ${d.failed} ${tr("failed")}, ${d.needs_human} ${tr("need a person")}`)}>{tr("Run worker")}</Button>}>
        {pubs.length === 0 ? <EmptyState title={tr("No publications yet")} /> : (
          <Table>
            <THead><TH>{tr("Site")}</TH><TH>{tr("Content")}</TH><TH>{tr("Mode")}</TH><TH>{tr("Status")}</TH><TH>{tr("Result")}</TH><TH align="right">{tr("Actions")}</TH></THead>
            <TBody>
              {pubs.map((p) => (
                <TR key={p.id}>
                  <TD strong>{p.site_name}</TD>
                  <TD className="max-w-xs">{p.content_title}</TD>
                  <TD><Badge tone={p.mode === "live" ? "red" : "purple"}>{p.mode}</Badge></TD>
                  <TD><StatusBadge value={p.status} /><div className="text-xs text-slate-500">{tr("attempts")}: {p.attempt_count} · {when(p.updated_at)}</div></TD>
                  <TD className="max-w-sm text-xs">
                    {p.live_url ? <a href={p.live_url} target="_blank" rel="noreferrer noopener" className="break-all text-blue-600 hover:underline">{p.live_url}</a> : null}
                    {p.artifact_path ? <div className="break-all text-slate-500">{tr("Artifact")}: {p.artifact_path}</div> : null}
                    {p.last_error ? <div className="text-red-600">{p.last_error}</div> : null}
                  </TD>
                  <TD align="right">
                    <div className="flex flex-wrap justify-end gap-1">
                      {["AWAITING_MANUAL", "SUBMITTED_PENDING_REVIEW", "NEEDS_REVIEW"].includes(p.status) && <Button size="xs" onClick={() => setUrlFor(p)}>{tr("Record live URL")}</Button>}
                      {["FAILED", "FAILED_VERIFICATION", "NEEDS_HUMAN"].includes(p.status) && <Button size="xs" variant="secondary" onClick={() => act(`rt-${p.id}`, `/publications/${p.id}/retry`)}>{tr("Retry")}</Button>}
                      {["QUEUED", "RETRY", "AWAITING_MANUAL", "FAILED_VERIFICATION", "NEEDS_HUMAN"].includes(p.status) && <Button size="xs" variant="ghost" onClick={() => act(`cn-${p.id}`, `/publications/${p.id}/cancel`)}>{tr("Cancel")}</Button>}
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Section>

      <Section title={tr("Backlink monitor")} description={tr("Fetches each page and reads the real link to tenderhub.lk and its rel attribute. Pages that block automated reads are reported as unverifiable, never as lost.")}
        actions={<Button size="sm" busy={busy === "monitor"} onClick={() => act("monitor", "/monitor/run", { limit: 25, older_than_hours: 0 }, (d) => `${tr("Checked")} ${d.checked} ${tr("pages")}`)}>{tr("Check all now")}</Button>}>
        {links.length === 0 ? <EmptyState title={tr("No tracked links")} description={tr("Links are tracked automatically after publishing, or use “Track URL” on a website for an existing listing.")} /> : (
          <Table>
            <THead><TH>{tr("Site")}</TH><TH>{tr("Page")}</TH><TH>{tr("Status")}</TH><TH>{tr("Type")}</TH><TH>{tr("Anchor")}</TH><TH>{tr("Checked")}</TH><TH align="right" /></THead>
            <TBody>
              {links.map((l) => (
                <TR key={l.id}>
                  <TD strong>{l.site_name}</TD>
                  <TD className="max-w-xs"><a href={l.page_url} target="_blank" rel="noreferrer noopener" className="break-all text-xs text-blue-600 hover:underline">{l.page_url}</a>{l.last_error ? <div className="text-xs text-yellow-700">{l.last_error}</div> : null}</TD>
                  <TD><StatusBadge value={l.status} /></TD>
                  <TD><StatusBadge value={l.classification} />{l.rel ? <div className="text-xs text-slate-500">rel=“{l.rel}”</div> : null}</TD>
                  <TD className="text-xs">{l.anchor_text || "—"}</TD>
                  <TD className="whitespace-nowrap text-xs">{when(l.last_checked_at)}</TD>
                  <TD align="right"><Button size="xs" variant="secondary" busy={busy === `lk-${l.id}`} onClick={() => act(`lk-${l.id}`, `/links/${l.id}/check`, {}, (d) => `${d.status}${d.classification ? ` (${d.classification})` : ""}`)}>{tr("Check")}</Button></TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Section>

      <Section title={tr("Activity")} description={tr("Every action with its time, actor and reason.")}>
        {activity.length === 0 ? <EmptyState title={tr("No activity yet")} /> : (
          <ul className="divide-y divide-slate-100 text-xs dark:divide-slate-800">
            {activity.map((a) => (
              <li key={a.id} className="flex flex-wrap gap-x-3 px-4 py-2">
                <span className="w-36 shrink-0 text-slate-500">{when(a.created_at)}</span>
                <span className="font-semibold text-slate-900 dark:text-white">{a.action}</span>
                <span className="text-slate-500">{a.entity_type} #{a.entity_id}</span>
                <span className="text-slate-500">{a.actor}</span>
                {a.payload_json && a.payload_json !== "{}" ? <span className="min-w-0 flex-1 break-all text-slate-600 dark:text-slate-300">{a.payload_json}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {adding && <SiteModal onClose={() => setAdding(false)} onSaved={(m) => { setAdding(false); notify(m); load(); }} onError={(m) => notify(m, "bad")} />}
      {regSite && <RegistrationModal site={regSite} onClose={() => setRegSite(null)} onSaved={(m) => { setRegSite(null); notify(m); load(); }} onError={(m) => notify(m, "bad")} />}
      {credSite && <CredentialModal target={credSite} onClose={() => setCredSite(null)} onSaved={async (m) => { setCredSite(null); notify(m); load(); }} onError={(m) => notify(m, "bad")} />}
      {policySite && <PolicyModal site={policySite} onClose={() => setPolicySite(null)} onSaved={async (m) => { setPolicySite(null); notify(m); load(); }} onError={(m) => notify(m, "bad")} />}
      {urlFor && <UrlModal title={tr("Record live URL")} description={`${urlFor.site_name}: ${tr("paste the public page that now links to TenderHub. It is checked immediately.")}`}
        onClose={() => setUrlFor(null)} onSubmit={async (url) => { const r = await act(`url-${urlFor.id}`, `/publications/${urlFor.id}/manual-url`, { live_url: url }, (d) => `${tr("Recorded")}: ${d.link?.status}`); if (r.ok) setUrlFor(null); }} />}
      {trackFor && <UrlModal title={tr("Track an existing listing")} description={`${trackFor.name}: ${tr("the page on this site that links to TenderHub.")}`}
        onClose={() => setTrackFor(null)} onSubmit={async (url) => { const r = await act(`tr-${trackFor.id}`, `/sites/${trackFor.id}/links`, { page_url: url }, (d) => `${d.status}${d.classification ? ` (${d.classification})` : ""}`); if (r.ok) setTrackFor(null); }} />}
    </div>
  );
}

function CredentialModal({ target, onClose, onSaved, onError }: { target: Site | "shared"; onClose: () => void; onSaved: (m: string) => void; onError: (m: string) => void }) {
  const { t: tr } = useLanguage();
  const shared = target === "shared";
  const [useShared, setUseShared] = useState(!shared && target.uses_shared_identity);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [publicationId, setPublicationId] = useState("");
  const [details, setDetails] = useState<Record<string, string>>({});
  const DETAILS: Array<[string, string]> = [["full_name", tr("Contact name")], ["phone", tr("Phone")], ["company", tr("Company")], ["address", tr("Address")], ["city", tr("City")]];
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    const extra = Object.fromEntries([...Object.entries(details), ["publication_id", publicationId]].map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
    const secret = { username: username.trim(), ...(password ? { password } : {}), ...(apiToken ? { api_token: apiToken } : {}), ...(Object.keys(extra).length ? { extra } : {}) };
    const res = shared
      ? await call("/identity", { method: "PUT", body: secret })
      : await call(`/sites/${target.id}/credential`, { method: "PUT", body: useShared ? { use_shared: true } : { secret } });
    setBusy(false);
    // Clear the secret from component state as soon as it is sent.
    setPassword(""); setApiToken("");
    if (res.ok) onSaved(tr("Credential saved (encrypted). Run “Test login” to verify it on this site."));
    else onError(res.error || tr("Could not save the credential."));
  };

  const clear = async () => {
    if (shared) return;
    const res = await call(`/sites/${target.id}/credential`, { method: "DELETE" });
    if (res.ok) onSaved(tr("Credential removed.")); else onError(res.error || tr("Could not remove the credential."));
  };

  return (
    <Modal open onClose={onClose} title={shared ? tr("Shared identity") : `${tr("Credential")} — ${target.name}`}
      description={shared ? tr("One authorised email and password that sites can opt into. It is never assumed to work: each site is tested separately.") : tr("Stored encrypted and never shown again. Use the shared identity only if this site accepts it.")}
      footer={<div className="flex justify-between gap-2">
        {!shared && target.has_credential ? <Button variant="danger" onClick={() => void clear()}>{tr("Remove")}</Button> : <span />}
        <div className="flex gap-2"><Button variant="secondary" onClick={onClose}>{tr("Cancel")}</Button>
          <Button busy={busy} disabled={!useShared && (!username.trim() || (!password && !apiToken))} onClick={() => void save()}>{tr("Save")}</Button></div>
      </div>}>
      <div className="space-y-4">
        {!shared && (
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={useShared} onChange={(e) => setUseShared(e.target.checked)} />{tr("Use the shared identity for this site")}</label>
        )}
        {!useShared && <>
          <Field label={tr("Email or username")}><input className={inputClass} autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
          <Field label={tr("Password")} hint={tr("Leave empty for API-only sites.")}><input className={inputClass} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
          {!shared && <>
            <Field label={tr("Official API token (optional)")} hint={tr("dev.to API key or Hashnode personal access token.")}><input className={inputClass} type="password" autoComplete="off" value={apiToken} onChange={(e) => setApiToken(e.target.value)} /></Field>
            <Field label={tr("Hashnode publication ID (optional)")}><input className={inputClass} autoComplete="off" value={publicationId} onChange={(e) => setPublicationId(e.target.value)} /></Field>
          </>}
          <p className="text-xs text-slate-500">{tr("Business details used to fill sign-up forms. Only what you enter here is used; nothing is made up. Saving replaces the stored details.")}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {DETAILS.map(([key, label]) => (
              <Field key={key} label={label}><input className={inputClass} autoComplete="off" value={details[key] || ""} onChange={(e) => setDetails((d) => ({ ...d, [key]: e.target.value }))} /></Field>
            ))}
          </div>
        </>}
      </div>
    </Modal>
  );
}

function PolicyModal({ site, onClose, onSaved, onError }: { site: Site; onClose: () => void; onSaved: (m: string) => void; onError: (m: string) => void }) {
  const { t: tr } = useLanguage();
  const [policy, setPolicy] = useState(site.automation_policy);
  const [publisher, setPublisher] = useState(site.publishing_capability.startsWith("api:") ? site.publishing_capability.slice(4) : "devto");
  const [confirmed, setConfirmed] = useState(false);
  const [loginUrl, setLoginUrl] = useState(site.login_url || "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    if (loginUrl !== (site.login_url || "")) {
      const u = await call(`/sites/${site.id}`, { method: "PUT", body: { login_url: loginUrl } });
      if (!u.ok) { setBusy(false); onError(u.error || tr("Could not save the login URL.")); return; }
    }
    const res = await call(`/sites/${site.id}/automation`, { method: "PUT", body: { policy, publisher, terms_confirmed: confirmed } });
    setBusy(false);
    if (res.ok) onSaved(tr("Automation settings saved.")); else onError(res.error || tr("Could not save."));
  };
  return (
    <Modal open onClose={onClose} title={`${tr("Automation")} — ${site.name}`}
      description={tr("Manual is the default and the safe choice. Enable automation only where the site's own terms allow automated or API publishing.")}
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>{tr("Cancel")}</Button><Button busy={busy} onClick={() => void save()}>{tr("Save")}</Button></div>}>
      <div className="space-y-4">
        <Field label={tr("Login URL")}><input className={inputClass} value={loginUrl} onChange={(e) => setLoginUrl(e.target.value)} placeholder="https://" /></Field>
        <Field label={tr("Publishing")}>
          <select className={inputClass} value={policy} onChange={(e) => setPolicy(e.target.value)}>
            <option value="manual">{tr("Manual — a person submits and records the URL")}</option>
            <option value="api">{tr("Official API")}</option>
            <option value="browser_permitted">{tr("Browser form (terms allow automation)")}</option>
          </select>
        </Field>
        {policy === "api" && (
          <Field label={tr("API publisher")}>
            <select className={inputClass} value={publisher} onChange={(e) => setPublisher(e.target.value)}>
              <option value="devto">dev.to</option><option value="hashnode">Hashnode</option>
            </select>
          </Field>
        )}
        {policy !== "manual" && (
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            {tr("I have checked this site's terms of service and they allow automated publishing for our account. This confirmation is recorded with my name.")}</label>
        )}
      </div>
    </Modal>
  );
}

function UrlModal({ title, description, onClose, onSubmit }: { title: string; description: string; onClose: () => void; onSubmit: (url: string) => Promise<void> }) {
  const { t: tr } = useLanguage();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal open onClose={onClose} title={title} description={description}
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>{tr("Cancel")}</Button>
        <Button busy={busy} disabled={!/^https?:\/\/\S+$/.test(url.trim())} onClick={async () => { setBusy(true); await onSubmit(url.trim()); setBusy(false); }}>{tr("Save and check")}</Button></div>}>
      <Field label="URL"><input className={inputClass} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" /></Field>
    </Modal>
  );
}

function SiteModal({ onClose, onSaved, onError }: { onClose: () => void; onSaved: (m: string) => void; onError: (m: string) => void }) {
  const { t: tr } = useLanguage();
  const [f, setF] = useState({ name: "", url: "", login_url: "", registration_url: "", category: "", priority: "B", notes: "" });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((v) => ({ ...v, [k]: e.target.value }));
  const urlOk = (u: string) => !u.trim() || /^https?:\/\/\S+$/.test(u.trim());
  const valid = f.name.trim() && /^https?:\/\/\S+$/.test(f.url.trim()) && urlOk(f.login_url) && urlOk(f.registration_url);
  const save = async () => {
    setBusy(true);
    const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim()]).filter(([k, v]) => v || k === "name"));
    const res = await call<Site>("/sites", { method: "POST", body });
    setBusy(false);
    if (res.ok) onSaved(`${tr("Website added")}: ${res.data!.domain}. ${tr("Run Probe to check it.")}`);
    else onError(res.error || tr("Could not add the website."));
  };
  return (
    <Modal open onClose={onClose} title={tr("Add website")} description={tr("Add a site by hand. The domain must be new; each site is checked and signed in separately.")}
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>{tr("Cancel")}</Button><Button busy={busy} disabled={!valid} onClick={() => void save()}>{tr("Add")}</Button></div>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={tr("Name")}><input className={inputClass} value={f.name} onChange={set("name")} /></Field>
        <Field label={tr("Website URL")}><input className={inputClass} value={f.url} onChange={set("url")} placeholder="https://" /></Field>
        <Field label={tr("Login URL")}><input className={inputClass} value={f.login_url} onChange={set("login_url")} placeholder="https://" /></Field>
        <Field label={tr("Registration / submission URL")}><input className={inputClass} value={f.registration_url} onChange={set("registration_url")} placeholder="https://" /></Field>
        <Field label={tr("Category")}><input className={inputClass} value={f.category} onChange={set("category")} placeholder={tr("e.g. LK directory")} /></Field>
        <Field label={tr("Priority")}>
          <select className={inputClass} value={f.priority} onChange={set("priority")}>{["A", "B", "C", "D"].map((p) => <option key={p} value={p}>{p}</option>)}</select>
        </Field>
      </div>
      <Field label={tr("Notes")}><textarea className={`${inputClass} min-h-20`} value={f.notes} onChange={set("notes")} /></Field>
    </Modal>
  );
}

function RegistrationModal({ site, onClose, onSaved, onError }: { site: Site; onClose: () => void; onSaved: (m: string) => void; onError: (m: string) => void }) {
  const { t: tr } = useLanguage();
  const [url, setUrl] = useState(site.registration_url || "");
  const [config, setConfig] = useState(site.register_config ? JSON.stringify(site.register_config, null, 2) : "");
  const [enabled, setEnabled] = useState(site.auto_register);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    let parsed: unknown = null;
    if (config.trim()) {
      try { parsed = JSON.parse(config); } catch { onError(tr("The form configuration is not valid JSON.")); return; }
    }
    setBusy(true);
    const u = await call(`/sites/${site.id}`, { method: "PUT", body: { registration_url: url.trim(), register_config: parsed } });
    if (!u.ok) { setBusy(false); onError(u.error || tr("Could not save.")); return; }
    const r = await call(`/sites/${site.id}/auto-register`, { method: "PUT", body: { enabled, terms_confirmed: confirmed } });
    setBusy(false);
    if (r.ok) onSaved(enabled ? tr("Automatic registration enabled. Use “Auto sign-in” on the row.") : tr("Registration settings saved."));
    else onError(r.error || tr("Could not save."));
  };
  return (
    <Modal open onClose={onClose} title={`${tr("Registration")} — ${site.name}`}
      description={tr("When login fails and this site has never had an account, Auto sign-in can create it with the site's credential. CAPTCHA, Cloudflare and email verification still stop for a person. In test mode the form is filled but not submitted.")}
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>{tr("Cancel")}</Button><Button busy={busy} disabled={enabled && !site.auto_register && !confirmed} onClick={() => void save()}>{tr("Save")}</Button></div>}>
      <div className="space-y-4">
        <Field label={tr("Registration URL")}><input className={inputClass} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" /></Field>
        <Field label={tr("Form configuration (optional JSON)")} hint={tr("Without it only email, username and password fields are filled. Placeholders: {{email}} {{username}} {{password}} {{company}} {{website}} {{full_name}} {{first_name}} {{last_name}} {{phone}} {{address}} {{city}} {{description}}")}>
          <textarea className={`${inputClass} min-h-32 font-mono text-xs`} value={config} onChange={(e) => setConfig(e.target.value)}
            placeholder={'{\n  "fields": { "#name": "{{full_name}}", "#email": "{{email}}", "#password": "{{password}}" },\n  "check": ["#agree"],\n  "submit_selector": "button[type=submit]",\n  "failure_selector": ".error"\n}'} />
        </Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{tr("Allow automatic registration on this site")}</label>
        {enabled && !site.auto_register && (
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            {tr("I have checked this site's terms and they allow us to create our business account this way. This confirmation is recorded with my name.")}</label>
        )}
      </div>
    </Modal>
  );
}
