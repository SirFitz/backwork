// What Loki already has queued or done, per selector, so the retention job asks for each range once (BAC-106).
// Loki does not de-duplicate delete requests: before this, every 10-minute run added one per org and kind, and
// 73k of them made every query fail. Pure apart from the clock values passed in.

export const DAY_S = 86_400;
/** Re-read Loki's list this often; between reads the ledger trusts what this process asked for itself. */
export const LEDGER_REFRESH_MS = 6 * 3_600_000;

/** One delete request as Loki lists it (`GET /loki/api/v1/delete`). */
export interface DeleteRequest {
  query: string;
  startS: number;
  endS: number;
  /** "received" (pending), "processed", or a partial-progress string. Every listed request counts. */
  status: string;
}

/** Unix seconds rounded down to the start of the UTC day, so a day's runs all ask for the same end. */
export function floorDay(seconds: number): number {
  return Math.floor(seconds / DAY_S) * DAY_S;
}

export class DeleteLedger {
  private readonly ends = new Map<string, number>();
  private loadedAtMs: number | null = null;

  /** True when Loki's list has not been read yet, or not within LEDGER_REFRESH_MS. */
  isStale(nowMs: number): boolean {
    return this.loadedAtMs === null || nowMs - this.loadedAtMs >= LEDGER_REFRESH_MS;
  }

  /** Take in Loki's list: each selector keeps the latest end seen, here or there. */
  load(requests: readonly DeleteRequest[], nowMs: number): void {
    for (const r of requests) this.record(r.query, r.endS);
    this.loadedAtMs = nowMs;
  }

  /** The latest end Loki already has for this selector, if any. */
  coveredEnd(query: string): number | undefined {
    return this.ends.get(query);
  }

  /** A request for this selector up to `endS` is not needed: one already reaches it. */
  covers(query: string, endS: number): boolean {
    const covered = this.ends.get(query);
    return covered !== undefined && covered >= endS;
  }

  record(query: string, endS: number): void {
    const covered = this.ends.get(query);
    if (covered === undefined || endS > covered) this.ends.set(query, endS);
  }
}

/** Narrow one entry of Loki's JSON list; anything malformed is skipped rather than trusted. */
export function parseDeleteRequest(raw: unknown): DeleteRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const query = o.query;
  const start = Number(o.start_time);
  const end = Number(o.end_time);
  if (typeof query !== "string" || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { query, startS: Math.floor(start), endS: Math.floor(end), status: typeof o.status === "string" ? o.status : "" };
}
