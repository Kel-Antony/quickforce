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
  /** Author's Salesforce username, used to tell the user's own changes apart. */
  createdByUsername?: string;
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
  /** Submitter's Salesforce username. */
  createdByUsername?: string;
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
  CreatedBy: { Name: string | null; Username: string | null } | null;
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
  // Skip changes Salesforce makes itself: release tasks and limit changes come from a
  // hidden internal user (CreatedBy.Name is null), and recalculations from Automated Process.
  // Integration users that agents act through are real users and stay in.
  const result = await conn.query<SetupAuditTrailRecord>(
    "SELECT Id, Action, Section, Display, CreatedDate, CreatedBy.Name, CreatedBy.Username, DelegateUser FROM SetupAuditTrail " +
      "WHERE CreatedBy.Name != null AND CreatedBy.UserType != 'AutomatedProcess' " +
      `ORDER BY CreatedDate DESC LIMIT ${n}`,
  );
  return result.records.map((r) => ({
    kind: "setup",
    id: r.Id,
    display: r.Display?.trim() || r.Action || "Setup change",
    action: r.Action ?? "",
    section: r.Section ?? "",
    createdDate: r.CreatedDate,
    createdBy: r.CreatedBy?.Name ?? undefined,
    createdByUsername: r.CreatedBy?.Username ?? undefined,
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
  const names = new Map<string, { name: string; username: string }>();
  if (userIds.length > 0) {
    try {
      const users = await conn.query<{ Id: string; Name: string; Username: string }>(
        `SELECT Id, Name, Username FROM User WHERE Id IN (${userIds.map((id) => `'${id}'`).join(",")})`,
      );
      for (const u of users.records) {
        const user = { name: u.Name, username: u.Username };
        names.set(u.Id, user);
        names.set(u.Id.slice(0, 15), user);
      }
    } catch {
      // Names are nice to have; show deployments without them.
    }
  }

  const userFor = (id: string | null) => (id ? (names.get(id) ?? names.get(id.slice(0, 15))) : undefined);
  return records.map((r) => ({
    kind: "deploy",
    id: r.Id,
    status: r.Status ?? "Pending",
    checkOnly: r.CheckOnly === true,
    date: r.StartDate ?? r.CreatedDate ?? new Date(0).toISOString(),
    completedDate: r.CompletedDate ?? undefined,
    createdBy: userFor(r.CreatedById)?.name,
    createdByUsername: userFor(r.CreatedById)?.username,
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

export function changeDate(change: RecentChange): string {
  return change.kind === "setup" ? change.createdDate : change.date;
}

/** True when the change was made by the given user (compared by username). */
export function isOwnChange(change: RecentChange, username: string): boolean {
  return (
    (change.kind === "deploy" || !change.delegateUser) &&
    change.createdByUsername?.toLowerCase() === username.toLowerCase()
  );
}

const DISPLAY_REWRITES: [RegExp, string][] = [
  [/^Set new password for user (.+)$/i, "Password reset: $1"],
  [/^Reset password for user (.+)$/i, "Password reset: $1"],
  [/^Froze user account for (.+)$/i, "Froze $1"],
  [/^Unfroze user account for (.+)$/i, "Unfroze $1"],
  [/^Activated user (.+)$/i, "Activated $1"],
  [/^Deactivated user (.+)$/i, "Deactivated $1"],
  [/^Logged in using Login-As access for (.+)$/i, "Logged in as $1"],
  [/^Email change attempted for user (.+?)(?: from .+ to .+)?$/i, "Email change: $1"],
  [/^For user ([^,]+), the User Verified Email status changed to verified.*$/i, "Email verified: $1"],
  [/^Created new user (.+)$/i, "New user: $1"],
];

/**
 * A short version of a Setup Audit Trail description for narrow widget rows:
 * drops record IDs and rewrites common phrasings. The full text stays in `display`.
 */
export function compactDisplay(display: string): string {
  let text = display
    .replace(/\s*\((?:User)?ID:\s*\[?[a-zA-Z0-9]{15,18}\]?\)/gi, "")
    .replace(/\s*\[[a-zA-Z0-9]{15,18}\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  for (const [pattern, replacement] of DISPLAY_REWRITES) {
    if (pattern.test(text)) {
      text = text.replace(pattern, replacement);
      break;
    }
  }
  return text;
}
