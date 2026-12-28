import { describe, expect, test } from "bun:test";
import { DeleteLedger, LEDGER_REFRESH_MS, floorDay, parseDeleteRequest } from "./delete-ledger";

describe("floorDay", () => {
  test("rounds unix seconds down to the UTC day", () => {
    expect(floorDay(Date.UTC(2026, 11, 28, 23, 59, 59) / 1000)).toBe(Date.UTC(2026, 11, 28) / 1000);
    expect(floorDay(Date.UTC(2026, 11, 28) / 1000)).toBe(Date.UTC(2026, 11, 28) / 1000);
  });
});

describe("parseDeleteRequest", () => {
  test("reads Loki's list entry (times as numbers, fractional allowed)", () => {
    expect(parseDeleteRequest({ request_id: "6ff7519e", start_time: 1791936000, end_time: 1794326400.5, query: '{org_id="A"}', status: "received", created_at: 1794585937.818 }))
      .toEqual({ query: '{org_id="A"}', startS: 1791936000, endS: 1794326400, status: "received" });
  });

  test("skips malformed entries", () => {
    expect(parseDeleteRequest(null)).toBeNull();
    expect(parseDeleteRequest({ query: 1, start_time: 1, end_time: 2 })).toBeNull();
    expect(parseDeleteRequest({ query: "{}", start_time: "x", end_time: 2 })).toBeNull();
  });
});

describe("DeleteLedger", () => {
  test("keeps the latest end per selector and covers anything up to it", () => {
    const l = new DeleteLedger();
    l.load([
      { query: "a", startS: 0, endS: 100, status: "processed" },
      { query: "a", startS: 0, endS: 300, status: "received" },
      { query: "a", startS: 0, endS: 200, status: "processed" },
    ], 0);
    expect(l.coveredEnd("a")).toBe(300);
    expect(l.covers("a", 300)).toBe(true);
    expect(l.covers("a", 301)).toBe(false);
    expect(l.covers("b", 1)).toBe(false);
    l.record("a", 250);
    expect(l.coveredEnd("a")).toBe(300);
  });

  test("is stale until loaded, then again after the refresh interval", () => {
    const l = new DeleteLedger();
    expect(l.isStale(1_000)).toBe(true);
    l.load([], 1_000);
    expect(l.isStale(1_000 + LEDGER_REFRESH_MS - 1)).toBe(false);
    expect(l.isStale(1_000 + LEDGER_REFRESH_MS)).toBe(true);
  });

  test("a reload never forgets what this process asked for", () => {
    const l = new DeleteLedger();
    l.record("a", 500);
    l.load([{ query: "a", startS: 0, endS: 100, status: "processed" }], 0);
    expect(l.coveredEnd("a")).toBe(500);
  });
});
