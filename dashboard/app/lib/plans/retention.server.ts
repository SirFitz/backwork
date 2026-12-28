// Keeps limited organisations inside their plan. Loki holds the data, so this asks it to delete:
// anything older than the plan's retention, and, for an organisation with a rolling window, everything
// older than the point that leaves its newest `maxRequests` requests and `maxBytes` of data
// (lib/plans/window.ts). Collection never stops; the oldest data is what goes. Runs every few
// minutes inside the dashboard, and every call is safe to repeat. Loki does not de-duplicate delete requests, so each
// selector's end is rounded down to the day and only asked for when no listed request reaches it yet (BAC-106).
import { ne } from "drizzle-orm";
import { billing } from "~/lib/billing/index.server";
import { db, ensureSchema } from "~/db/index.server";
import { orgs } from "~/db/schema";
import { config } from "~/lib/config.server";
import { DeleteLedger, floorDay, parseDeleteRequest, type DeleteRequest } from "./delete-ledger";
import { isCapped, limitsFor, type Limits } from "./limits";
import { bucketsSince, loadBuckets, pruneBuckets } from "./usage.server";
import { windowCutoff, type Bucket } from "./window";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const TRIM_EVERY_MS = 10 * 60_000;
const TRIALS_EVERY_MS = 6 * HOUR_MS;
const FIRST_RUN_AFTER_MS = 2 * 60_000;
/** The stack's longest retention is 30 days, so older data cannot exist (and Loki refuses queries longer than 721 h). */
const LOOKBACK_MS = 30 * DAY_MS;
/** A repeat run re-asks for this much before the last cut, in case a delete was lost. */
const OVERLAP_S = 2 * 3600;

/** What this job needs from Loki. */
export interface LokiOps {
  /** Ask the compactor to delete a stream's lines between two unix-second times. */
  remove(query: string, startSeconds: number, endSeconds: number): Promise<void>;
  /** Every delete request Loki holds, pending or processed. */
  list(): Promise<DeleteRequest[]>;
}

/** The counters this job reads and forgets. */
export interface BucketStore {
  load(orgId: string, sinceS: number): Promise<Bucket[]>;
  prune(orgId: string, beforeS: number): Promise<void>;
}

/** Unix seconds of "now minus days", rounded down to the day so a day's runs ask for the same thing. */
export function expiryEnd(nowMs: number, days: number): number {
  return floorDay(Math.floor((nowMs - days * DAY_MS) / 1000));
}

const selector = (orgId: string, kind?: "hop" | "log"): string => `{org_id="${orgId}"${kind ? `,kind="${kind}"` : ""}}`;

export interface TrimReport {
  orgId: string;
  expired: string[];
  /** Unix seconds, rounded down to the day: everything older was deleted. Null when the window fits. */
  cutoffS: number | null;
  /** New delete requests sent this run (0 when Loki already had them all). */
  requested: number;
}

/** Ask Loki to delete a range unless a request it already holds reaches as far. True when a request was sent. */
async function askOnce(loki: LokiOps, ledger: DeleteLedger, query: string, startS: number, endS: number): Promise<boolean> {
  if (ledger.covers(query, endS)) return false;
  await loki.remove(query, startS, endS);
  ledger.record(query, endS);
  return true;
}

/** Delete a limited organisation's expired data and anything outside its rolling window. */
export async function trimOrg(
  orgId: string,
  limits: Limits,
  loki: LokiOps,
  store: BucketStore,
  nowMs: number,
  lastCutS: Map<string, number> = new Map(),
  ledger: DeleteLedger = new DeleteLedger(),
): Promise<TrimReport> {
  const fullStartS = floorDay(Math.floor((nowMs - LOOKBACK_MS) / 1000));
  const expired: string[] = [];
  let requested = 0;
  const ages: Array<["hop" | "log", number | null]> = [["hop", limits.hopDays], ["log", limits.logDays]];
  for (const [kind, days] of ages) {
    if (days === null) continue;
    if (await askOnce(loki, ledger, selector(orgId, kind), fullStartS, expiryEnd(nowMs, days))) requested++;
    expired.push(`${kind}:${days}d`);
  }
  let cutoffS: number | null = null;
  if (isCapped(limits)) {
    const buckets = await store.load(orgId, bucketsSince(nowMs));
    const windowS = windowCutoff(buckets, limits.maxRequests, limits.maxBytes);
    if (windowS !== null) {
      // Rounded down to the day: at most one request per day, at the price of keeping up to a day past the cap.
      cutoffS = floorDay(windowS);
      // The first cut after a restart sweeps the whole lookback (data older than the counters is still there);
      // later cuts only need the stretch since the last one.
      const previous = lastCutS.get(orgId);
      const startS = previous === undefined ? fullStartS : Math.max(fullStartS, previous - OVERLAP_S);
      if (await askOnce(loki, ledger, selector(orgId), startS, cutoffS)) requested++;
      lastCutS.set(orgId, cutoffS);
      await store.prune(orgId, cutoffS);
    }
  }
  return { orgId, expired, cutoffS, requested };
}

// ---- Loki over HTTP -------------------------------------------------------------------------

export const lokiOps: LokiOps = {
  async remove(query, startSeconds, endSeconds) {
    if (endSeconds <= startSeconds) return;
    const qs = new URLSearchParams({ query, start: String(startSeconds), end: String(endSeconds) });
    const res = await fetch(`${config.lokiUrl}/loki/api/v1/delete?${qs}`, { method: "POST", signal: AbortSignal.timeout(30_000) });
    // A range Loki rejects as invalid is not retried as a failure.
    if (!res.ok && res.status !== 400) throw new Error(`loki delete ${res.status}`);
  },
  async list() {
    const res = await fetch(`${config.lokiUrl}/loki/api/v1/delete`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`loki delete list ${res.status}`);
    const body: unknown = await res.json();
    if (!Array.isArray(body)) throw new Error("loki delete list: not an array");
    return body.map(parseDeleteRequest).filter((r): r is DeleteRequest => r !== null);
  },
};

const dbStore: BucketStore = { load: loadBuckets, prune: pruneBuckets };
const lastCut = new Map<string, number>();
const ledger = new DeleteLedger();

// ---- the schedule ---------------------------------------------------------------------------

/** Trim every limited organisation. One organisation failing does not stop the rest. */
export async function runPlanTrim(
  loki: LokiOps = lokiOps,
  store: BucketStore = dbStore,
  nowMs: number = Date.now(),
  known: DeleteLedger = ledger,
): Promise<TrimReport[]> {
  await ensureSchema();
  if (known.isStale(nowMs)) {
    try {
      known.load(await loki.list(), nowMs);
    } catch (e: unknown) {
      // Without Loki's list a run could only add duplicates; the next run tries again.
      console.error(JSON.stringify({ msg: "plan trim skipped: delete list unavailable", error: e instanceof Error ? e.message : String(e) }));
      return [];
    }
  }
  const rows = await db
    .select({ id: orgs.id, plan: orgs.plan, requestsLimit: orgs.requestsLimit, storageLimitBytes: orgs.storageLimitBytes })
    .from(orgs)
    .where(ne(orgs.plan, "unmetered"));
  const reports: TrimReport[] = [];
  for (const r of rows) {
    const limits = limitsFor(r);
    if (!limits) continue;
    try {
      const report = await trimOrg(r.id, limits, loki, store, nowMs, lastCut, known);
      reports.push(report);
      if (report.requested > 0) console.log(JSON.stringify({ msg: "plan trim", ...report }));
    } catch (e: unknown) {
      console.error(JSON.stringify({ msg: "plan trim failed", orgId: r.id, error: e instanceof Error ? e.message : String(e) }));
    }
  }
  return reports;
}

declare global {
  // eslint-disable-next-line no-var
  var __bwPlanJobs: boolean | undefined;
}

/** Start the schedules once per process. Safe to call on every request. */
export function startPlanJobs(): void {
  if (globalThis.__bwPlanJobs) return;
  globalThis.__bwPlanJobs = true;
  // One run at a time: an overlapping run would not yet see the other's requests and could repeat them.
  let trimming = false;
  const trim = (): void => {
    if (trimming) return;
    trimming = true;
    void runPlanTrim()
      .catch((e: unknown) => console.error("plan trim", e))
      .finally(() => {
        trimming = false;
      });
  };
  // Trials that ran out go back to Free (BAC-57).
  const trials = (): void => void billing().settleTrials().catch((e: unknown) => console.error("billing: settle trials", e));
  setTimeout(trim, FIRST_RUN_AFTER_MS).unref();
  setTimeout(trials, FIRST_RUN_AFTER_MS).unref();
  setInterval(trim, TRIM_EVERY_MS).unref();
  setInterval(trials, TRIALS_EVERY_MS).unref();
}
