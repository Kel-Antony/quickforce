import { LocalStorage } from "@raycast/api";
import { getConnection } from "./sfdx";
import { getTrustAlerts, TrustAlert } from "./trust";

/**
 * Org health data: failed async Apex jobs and Salesforce Trust alerts for the org's instance.
 * Read-only queries; the only write is caching the org's instance name in LocalStorage.
 */

// Widget runs must finish well under 30 s: connect (<= 8 s) + jobs query (<= 10 s) in series,
// with the whole Trust lookup (<= 8 s) running alongside the jobs query.
const CONNECT_TIMEOUT_MS = 8000;
const QUERY_TIMEOUT_MS = 10000;
const TRUST_FETCH_TIMEOUT_MS = 5000;
const TRUST_TOTAL_TIMEOUT_MS = 8000;
const INSTANCE_CACHE_PREFIX = "org-health:instance:";
const INSTANCE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const MONITORED_JOB_TYPES = ["BatchApex", "Queueable", "Future", "ScheduledApex"] as const;

export interface FailedApexJob {
  id: string;
  className?: string;
  jobType: string;
  status: string;
  extendedStatus?: string;
  numberOfErrors: number;
  totalJobItems: number;
  /** ISO datetime. */
  completedDate: string;
}

export interface OrgHealth {
  failedJobs: FailedApexJob[];
  /** Salesforce instance, e.g. "NA224". Undefined if it couldn't be determined. */
  instanceName?: string;
  /** Empty when there are no alerts or Trust couldn't be reached. */
  trustAlerts: TrustAlert[];
}

/** Thrown when the running user can't see AsyncApexJob (needs "View Setup and Configuration"). */
export class ApexJobsAccessError extends Error {
  constructor(message = "You don't have permission to view Apex jobs in this org") {
    super(message);
    this.name = "ApexJobsAccessError";
  }
}

function withTimeout<T>(promise: PromiseLike<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out (ETIMEDOUT)`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function connect(target: string) {
  return withTimeout(getConnection(target), CONNECT_TIMEOUT_MS, "Connecting to the org");
}

/** SOQL datetime literal (no milliseconds), e.g. 2026-12-12T13:00:00Z */
export function soqlDateTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function buildFailedJobsQuery(since: Date, limit: number): string {
  const types = MONITORED_JOB_TYPES.map((t) => `'${t}'`).join(",");
  return (
    "SELECT Id, ApexClass.Name, JobType, Status, ExtendedStatus, NumberOfErrors, TotalJobItems, CompletedDate " +
    "FROM AsyncApexJob " +
    "WHERE (Status = 'Failed' OR (Status = 'Completed' AND NumberOfErrors > 0)) " +
    `AND CompletedDate >= ${soqlDateTime(since)} ` +
    `AND JobType IN (${types}) ` +
    `ORDER BY CompletedDate DESC LIMIT ${Math.max(1, Math.floor(limit))}`
  );
}

interface AsyncApexJobRecord {
  Id: string;
  ApexClass?: { Name?: string } | null;
  JobType: string;
  Status: string;
  ExtendedStatus?: string | null;
  NumberOfErrors?: number | null;
  TotalJobItems?: number | null;
  CompletedDate: string;
}

function isAccessError(error: unknown): boolean {
  const code = (error as { errorCode?: string } | undefined)?.errorCode ?? "";
  const text = `${code} ${error instanceof Error ? error.message : String(error)}`;
  return /INSUFFICIENT_ACCESS|INVALID_TYPE|sObject type 'AsyncApexJob' is not supported/i.test(text);
}

/**
 * Async Apex jobs (batch, queueable, future, scheduled) that failed, or completed with errors,
 * in the last `hours` hours. Newest first.
 */
export async function getFailedApexJobs(
  target: string,
  options: { hours?: number; limit?: number } = {},
): Promise<FailedApexJob[]> {
  const since = new Date(Date.now() - (options.hours ?? 24) * 60 * 60 * 1000);
  const conn = await connect(target);
  let records: AsyncApexJobRecord[];
  try {
    const result = await withTimeout(
      conn.query<AsyncApexJobRecord>(buildFailedJobsQuery(since, options.limit ?? 20)),
      QUERY_TIMEOUT_MS,
      "Apex jobs query",
    );
    records = result.records;
  } catch (error) {
    if (isAccessError(error)) throw new ApexJobsAccessError();
    throw error;
  }
  return records.map((r) => ({
    id: r.Id,
    className: r.ApexClass?.Name || undefined,
    jobType: r.JobType,
    status: r.Status,
    extendedStatus: r.ExtendedStatus?.trim() || undefined,
    numberOfErrors: r.NumberOfErrors ?? 0,
    totalJobItems: r.TotalJobItems ?? 0,
    completedDate: r.CompletedDate,
  }));
}

/**
 * The org's Salesforce instance (e.g. "NA224"), cached in LocalStorage per username for 7 days.
 * @param username cache key; pass the org's username (not an alias, which can be reassigned).
 */
export async function getOrgInstanceName(target: string, username: string): Promise<string | undefined> {
  const cacheKey = `${INSTANCE_CACHE_PREFIX}${username}`;
  try {
    const cached = await LocalStorage.getItem<string>(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached) as { instance?: string; fetchedAt?: number };
      if (parsed.instance && parsed.fetchedAt && Date.now() - parsed.fetchedAt < INSTANCE_CACHE_TTL_MS) {
        return parsed.instance;
      }
    }
  } catch {
    // Corrupt cache entry: fall through and refetch.
  }

  const conn = await connect(target);
  const result = await withTimeout(
    conn.query<{ InstanceName?: string | null }>("SELECT InstanceName FROM Organization LIMIT 1"),
    QUERY_TIMEOUT_MS,
    "Organization query",
  );
  const instance = result.records[0]?.InstanceName?.trim() || undefined;
  if (instance) {
    await LocalStorage.setItem(cacheKey, JSON.stringify({ instance, fetchedAt: Date.now() }));
  }
  return instance;
}

/** Trust alerts for the org's instance. Never throws: any failure yields no alerts. */
export async function getOrgTrustAlerts(
  target: string,
  username: string,
): Promise<{ instanceName?: string; alerts: TrustAlert[] }> {
  let instanceName: string | undefined;
  try {
    const alerts = await withTimeout(
      (async () => {
        instanceName = await getOrgInstanceName(target, username);
        return instanceName ? await getTrustAlerts(instanceName, { timeoutMs: TRUST_FETCH_TIMEOUT_MS }) : [];
      })(),
      TRUST_TOTAL_TIMEOUT_MS,
      "Trust lookup",
    );
    return { instanceName, alerts };
  } catch {
    return { instanceName, alerts: [] };
  }
}

/** Failed jobs and Trust alerts, fetched in parallel. Only the jobs query can throw. */
export async function getOrgHealth(
  target: string,
  username: string,
  options: { hours?: number; limit?: number } = {},
): Promise<OrgHealth> {
  // Authenticate once up front so both branches share the cached connection.
  await connect(target);
  const [failedJobs, trust] = await Promise.all([
    getFailedApexJobs(target, options),
    getOrgTrustAlerts(target, username),
  ]);
  return { failedJobs, instanceName: trust.instanceName, trustAlerts: trust.alerts };
}
