import { getConnection } from "./sfdx";

/**
 * Read-only queries behind the Recent Changes widget: the org's latest Setup
 * Audit Trail entries and metadata deployments. Kept free of UI code so they
 * can be reused elsewhere (for example as Raycast AI tools).
 */

export const SETUP_AUDIT_TRAIL_PATH = "/lightning/setup/SecurityEvents/home";
export const DEPLOYMENT_STATUS_PATH = "/lightning/setup/DeployStatus/home";

export interface SetupChange {
  kind: "setup";
  id: string;
  /** Human-readable description, e.g. "Changed Account field Industry". */
  display: string;
  /** API action name, e.g. "changedCFLength". */
  action: string;
  /** Setup area, e.g. "Customize Accounts". May be empty. */
  section: string;
  /** ISO timestamp. */
  createdDate: string;
  createdBy?: string;
  /** Set when an admin acted as someone else (Login-As). */
  delegateUser?: string;
}

export type DeployStatus =
  "Pending" | "InProgress" | "Succeeded" | "SucceededPartial" | "Failed" | "Canceling" | "Canceled" | string;

export interface Deployment {
  kind: "deploy";
  id: string;
  status: DeployStatus;
  /** True for a validation (check-only) deploy. */
  checkOnly: boolean;
  /** ISO timestamp: StartDate, else CreatedDate. */
  date: string;
  completedDate?: string;
  createdBy?: string;
  componentsDeployed: number;
  componentErrors: number;
  testErrors: number;
}

export type RecentChange = SetupChange | Deployment;

export interface RecentChanges {
  /** Setup changes and deployments merged, newest first. */
  items: RecentChange[];
  /**
   * Why Setup changes are missing, if they are: the user lacks
   * "View Setup and Configuration". Deployments may still be present.
   */
  setupUnavailable?: "no-permission";
  /** True when the deployment query failed and deployments were left out. */
  deploymentsUnavailable?: boolean;
}

interface SetupAuditTrailRecord {
  Id: string;
  Action: string | null;
  Section: string | null;
  Display: string | null;
  CreatedDate: string;
  CreatedBy: { Name: string | null } | null;
  DelegateUser: string | null;
}

interface DeployRequestRecord {
  Id: string;
  Status: string | null;
  CheckOnly: boolean | null;
  StartDate: string | null;
  CompletedDate: string | null;
  CreatedDate: string | null;
  CreatedById: string | null;
  NumberComponentsDeployed: number | null;
  NumberComponentErrors: number | null;
  NumberTestErrors: number | null;
}

const SF_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

/** Latest Setup Audit Trail entries, newest first. Requires "View Setup and Configuration". */
export async function getRecentSetupChanges(target: string, limit = 10): Promise<SetupChange[]> {
  const conn = await getConnection(target);
  const n = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await conn.query<SetupAuditTrailRecord>(
    `SELECT Id, Action, Section, Display, CreatedDate, CreatedBy.Name, DelegateUser FROM SetupAuditTrail ORDER BY CreatedDate DESC LIMIT ${n}`,
  );
  return result.records.map((r) => ({
    kind: "setup",
    id: r.Id,
    display: r.Display?.trim() || r.Action || "Setup change",
    action: r.Action ?? "",
    section: r.Section ?? "",
    createdDate: r.CreatedDate,
    createdBy: r.CreatedBy?.Name ?? undefined,
    delegateUser: r.DelegateUser?.trim() || undefined,
  }));
}

/**
 * Latest metadata deployments and validations (Tooling API DeployRequest), newest first.
 * Submitter names are resolved with a single User query; if that fails, names are left out.
 */
export async function getRecentDeployments(target: string, limit = 5): Promise<Deployment[]> {
  const conn = await getConnection(target);
  const n = Math.max(1, Math.min(200, Math.floor(limit)));
  // CreatedDate is always set (StartDate is null while Pending), so order by it.
  const result = await conn.tooling.query<DeployRequestRecord>(
    `SELECT Id, Status, CheckOnly, StartDate, CompletedDate, CreatedDate, CreatedById, NumberComponentsDeployed, NumberComponentErrors, NumberTestErrors FROM DeployRequest ORDER BY CreatedDate DESC LIMIT ${n}`,
  );
  const records = result.records;

  const userIds = [...new Set(records.map((r) => r.CreatedById).filter((id): id is string => !!id && SF_ID.test(id)))];
  const names = new Map<string, string>();
  if (userIds.length > 0) {
    try {
      const users = await conn.query<{ Id: string; Name: string }>(
        `SELECT Id, Name FROM User WHERE Id IN (${userIds.map((id) => `'${id}'`).join(",")})`,
      );
      for (const u of users.records) {
        names.set(u.Id, u.Name);
        names.set(u.Id.slice(0, 15), u.Name);
      }
    } catch {
      // Names are nice to have; show deployments without them.
    }
  }

  return records.map((r) => ({
    kind: "deploy",
    id: r.Id,
    status: r.Status ?? "Pending",
    checkOnly: r.CheckOnly === true,
    date: r.StartDate ?? r.CreatedDate ?? new Date(0).toISOString(),
    completedDate: r.CompletedDate ?? undefined,
    createdBy: r.CreatedById ? (names.get(r.CreatedById) ?? names.get(r.CreatedById.slice(0, 15))) : undefined,
    componentsDeployed: r.NumberComponentsDeployed ?? 0,
    componentErrors: r.NumberComponentErrors ?? 0,
    testErrors: r.NumberTestErrors ?? 0,
  }));
}

/** True if the error means the user can't read SetupAuditTrail ("View Setup and Configuration" missing). */
export function isSetupAccessError(error: unknown): boolean {
  const e = error as { errorCode?: string; name?: string; message?: string } | undefined;
  const text = `${e?.errorCode ?? ""} ${e?.name ?? ""} ${e?.message ?? String(error)}`;
  return /INSUFFICIENT_ACCESS|INVALID_TYPE|not supported/i.test(text) && !/INVALID_SESSION_ID/i.test(text);
}

function changeTime(change: RecentChange): number {
  const t = Date.parse(change.kind === "setup" ? change.createdDate : change.date);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Setup changes and deployments merged into one newest-first timeline.
 * Deployment failures never fail the call. A Setup Audit Trail permission
 * error is reported via `setupUnavailable`; any other Setup error is thrown.
 */
export async function getRecentChanges(
  target: string,
  options: { setupLimit?: number; deployLimit?: number; maxItems?: number } = {},
): Promise<RecentChanges> {
  const { setupLimit = 10, deployLimit = 5, maxItems = 8 } = options;
  const [setup, deploys] = await Promise.allSettled([
    getRecentSetupChanges(target, setupLimit),
    getRecentDeployments(target, deployLimit),
  ]);

  let setupUnavailable: RecentChanges["setupUnavailable"];
  const items: RecentChange[] = [];
  if (setup.status === "fulfilled") {
    items.push(...setup.value);
  } else if (isSetupAccessError(setup.reason)) {
    setupUnavailable = "no-permission";
  } else {
    throw setup.reason;
  }
  if (deploys.status === "fulfilled") items.push(...deploys.value);

  items.sort((a, b) => changeTime(b) - changeTime(a));
  return {
    items: items.slice(0, maxItems),
    setupUnavailable,
    deploymentsUnavailable: deploys.status === "rejected" || undefined,
  };
}

/** Short headline for a deployment, e.g. "Deploy succeeded · 42 components". */
export function describeDeployment(d: Deployment): string {
  const noun = d.checkOnly ? "Validation" : "Deploy";
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  switch (d.status) {
    case "Succeeded":
      return `${noun} succeeded · ${plural(d.componentsDeployed, "component")}`;
    case "SucceededPartial":
      return `${noun} partially succeeded · ${plural(d.componentErrors, "error")}`;
    case "Failed":
      if (d.testErrors > 0) return `${noun} failed · ${plural(d.testErrors, "test error")}`;
      if (d.componentErrors > 0) return `${noun} failed · ${plural(d.componentErrors, "component error")}`;
      return `${noun} failed`;
    case "InProgress":
      return `${noun} in progress`;
    case "Pending":
      return `${noun} pending`;
    case "Canceling":
      return `${noun} canceling`;
    case "Canceled":
      return `${noun} canceled`;
    default:
      return `${noun} ${String(d.status).toLowerCase()}`;
  }
}

/** Who made the change, e.g. "Jane Admin via John User" for Login-As. */
export function describeActor(change: RecentChange): string | undefined {
  if (change.kind === "deploy") return change.createdBy;
  if (change.createdBy && change.delegateUser) return `${change.createdBy} via ${change.delegateUser}`;
  return change.createdBy ?? change.delegateUser;
}

/** One-line plain-text summary, suitable for copying. */
export function summarizeChange(change: RecentChange): string {
  const what = change.kind === "setup" ? change.display : describeDeployment(change);
  const when = new Date(changeTime(change)).toLocaleString();
  const who = describeActor(change);
  const where = change.kind === "setup" && change.section ? ` [${change.section}]` : "";
  return `${what}${where} — ${who ? `${who}, ` : ""}${when}`;
}

/** Compact relative time like "now", "5m", "3h", "2d", "Jan 4". */
export function formatRelativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const minutes = Math.floor((now - t) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function changeDate(change: RecentChange): string {
  return change.kind === "setup" ? change.createdDate : change.date;
}
