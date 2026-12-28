import { describe, expect, test } from "bun:test";
import { limitsFor } from "./limits";
import { DeleteLedger } from "./delete-ledger";
import { expiryEnd, trimOrg, type BucketStore, type LokiOps } from "./retention.server";
import type { Bucket } from "./window";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 10, 13, 10, 30);
const free = limitsFor({ plan: "free", requestsLimit: null, storageLimitBytes: null })!;
const team = limitsFor({ plan: "team", requestsLimit: null, storageLimitBytes: null })!;

function fakes(buckets: Bucket[]): { loki: LokiOps; store: BucketStore; removed: Array<[string, number, number]>; pruned: number[] } {
  const removed: Array<[string, number, number]> = [];
  const pruned: number[] = [];
  return {
    removed, pruned,
    loki: { remove: async (q, s, e) => void removed.push([q, s, e]), list: async () => [] },
    store: { load: async () => buckets, prune: async (_o, before) => void pruned.push(before) },
  };
}

describe("expiryEnd", () => {
  test("is now minus the days, rounded down to the day, in unix seconds", () => {
    expect(expiryEnd(NOW, 3)).toBe(Date.UTC(2026, 10, 10) / 1000);
  });

  test("every run on the same day asks for the same end", () => {
    expect(expiryEnd(Date.UTC(2026, 10, 13, 0, 1), 3)).toBe(expiryEnd(Date.UTC(2026, 10, 13, 23, 59), 3));
    expect(expiryEnd(Date.UTC(2026, 10, 14, 0, 1), 3) - expiryEnd(Date.UTC(2026, 10, 13, 23, 59), 3)).toBe(86_400);
  });
});

describe("trimOrg", () => {
  const nowS = Math.floor(NOW / 1000);
  test("a window that fits only expires by age and prunes nothing", async () => {
    const f = fakes([{ startS: nowS - 600, requests: 10, bytes: 1000 }]);
    const r = await trimOrg("ORG", free, f.loki, f.store, NOW);
    expect(f.removed.map((x) => x[0])).toEqual(['{org_id="ORG",kind="hop"}', '{org_id="ORG",kind="log"}']);
    expect(r.cutoffS).toBeNull();
    expect(f.pruned).toEqual([]);
  });

  test("over the request cap: deletes everything older than the cut and forgets those counters", async () => {
    // newest 5-min bucket first: 60K, 60K -> the second would make 120K > 100K
    const f = fakes([
      { startS: nowS - 1800, requests: 60_000, bytes: 1 },
      { startS: nowS - 900, requests: 60_000, bytes: 1 },
      { startS: nowS - 600, requests: 60_000, bytes: 1 },
    ]);
    const r = await trimOrg("ORG", free, f.loki, f.store, NOW);
    const day = Date.UTC(2026, 10, 13) / 1000; // the cut (nowS - 600) rounded down to the day
    expect(r.cutoffS).toBe(day);
    expect(f.removed.at(-1)?.[0]).toBe('{org_id="ORG"}');
    expect(f.removed.at(-1)?.[2]).toBe(day);
    expect(f.pruned).toEqual([day]);
  });

  test("a repeat cut only re-asks for the stretch since the last one", async () => {
    const last = new Map<string, number>();
    const ledger = new DeleteLedger();
    const rows = (t: number): Bucket[] => [{ startS: t - 900, requests: 90_000, bytes: 1 }, { startS: t - 600, requests: 90_000, bytes: 1 }];
    const a = fakes(rows(nowS));
    await trimOrg("ORG", free, a.loki, a.store, NOW, last, ledger);
    const b = fakes(rows(nowS + 86_400));
    await trimOrg("ORG", free, b.loki, b.store, NOW + D, last, ledger);
    const firstStart = a.removed.at(-1)![1];
    const secondStart = b.removed.at(-1)![1];
    expect(secondStart).toBeGreaterThan(firstStart);
    expect(secondStart).toBe(Date.UTC(2026, 10, 13) / 1000 - 2 * 3600);
  });

  test("no request when Loki already holds one reaching the same end", async () => {
    const ledger = new DeleteLedger();
    const rows: Bucket[] = [{ startS: nowS - 900, requests: 90_000, bytes: 1 }, { startS: nowS - 600, requests: 90_000, bytes: 1 }];
    const a = fakes(rows);
    const first = await trimOrg("ORG", free, a.loki, a.store, NOW, new Map(), ledger);
    expect(first.requested).toBe(3);
    // Every later run that day (10-minute schedule) sends nothing, but still prunes the counters to the cut.
    for (let t = NOW + 600_000; t < Date.UTC(2026, 10, 14); t += 600_000) {
      const f = fakes(rows);
      const r = await trimOrg("ORG", free, f.loki, f.store, t, new Map(), ledger);
      expect(f.removed).toEqual([]);
      expect(r.requested).toBe(0);
      expect(f.pruned).toEqual([Date.UTC(2026, 10, 13) / 1000]);
    }
  });

  test("requests listed by Loki (old hour-rounded ends included) count as already asked", async () => {
    const ledger = new DeleteLedger();
    ledger.load([
      { query: '{org_id="ORG",kind="hop"}', startS: 0, endS: expiryEnd(NOW, free.hopDays!) + 3600, status: "processed" },
      { query: '{org_id="ORG",kind="log"}', startS: 0, endS: expiryEnd(NOW, free.logDays!), status: "received" },
    ], NOW);
    const f = fakes([{ startS: nowS - 600, requests: 10, bytes: 1000 }]);
    const r = await trimOrg("ORG", free, f.loki, f.store, NOW, new Map(), ledger);
    expect(f.removed).toEqual([]);
    expect(r.requested).toBe(0);
  });

  test("exactly one request per selector when the cutoff advances by a day", async () => {
    const ledger = new DeleteLedger();
    const fits: Bucket[] = [{ startS: nowS - 600, requests: 10, bytes: 1000 }];
    await trimOrg("ORG", free, fakes(fits).loki, fakes(fits).store, NOW, new Map(), ledger);
    const f = fakes(fits);
    const r = await trimOrg("ORG", free, f.loki, f.store, NOW + D, new Map(), ledger);
    expect(f.removed.map((x) => [x[0], x[2]])).toEqual([
      ['{org_id="ORG",kind="hop"}', expiryEnd(NOW, free.hopDays!) + 86_400],
      ['{org_id="ORG",kind="log"}', expiryEnd(NOW, free.logDays!) + 86_400],
    ]);
    expect(r.requested).toBe(2);
  });

  test("a failed request is not recorded, so the next run asks again", async () => {
    const ledger = new DeleteLedger();
    const fits: Bucket[] = [{ startS: nowS - 600, requests: 10, bytes: 1000 }];
    const failing: LokiOps = { remove: async () => { throw new Error("loki delete 503"); }, list: async () => [] };
    await expect(trimOrg("ORG", free, failing, fakes(fits).store, NOW, new Map(), ledger)).rejects.toThrow("503");
    const f = fakes(fits);
    await trimOrg("ORG", free, f.loki, f.store, NOW + 600_000, new Map(), ledger);
    expect(f.removed.length).toBe(2);
  });

  test("a plan with no window is never cut by size", async () => {
    const f = fakes([{ startS: nowS - 600, requests: 1e9, bytes: 1e12 }]);
    const r = await trimOrg("ORG", team, f.loki, f.store, NOW);
    expect(r.cutoffS).toBeNull();
    expect(f.removed.map((x) => x[0])).toEqual(['{org_id="ORG",kind="hop"}', '{org_id="ORG",kind="log"}']);
  });
});
