import { launchCommand, LaunchType, showToast, Toast } from "@raycast/api";
import { getAllOrgMetadata, listOrgs, SalesforceOrg } from "./sfdx";

/**
 * Shared helpers for widgets: pick which org a widget reads from, and turn
 * failures into the short title/subtitle pair a Widget.EmptyState shows.
 */

export interface WidgetOrg {
  org: SalesforceOrg;
  /** Alias or username, ready to pass to sfdx.ts helpers such as getConnection. */
  target: string;
  /** Display name: the user's custom label, else the alias, else the username. */
  label: string;
}

export type WidgetErrorKind = "no-org" | "org-not-found" | "auth-expired" | "offline" | "other";

export class WidgetOrgError extends Error {
  constructor(
    public kind: WidgetErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "WidgetOrgError";
  }
}

/**
 * Resolve the org a widget should read from.
 * @param preferredOrg the widget's "org" preference: an alias or username. Blank means the sf CLI default org.
 */
export async function resolveWidgetOrg(preferredOrg?: string): Promise<WidgetOrg> {
  const wanted = preferredOrg?.trim();
  const orgs = await listOrgs();

  let org: SalesforceOrg | undefined;
  if (wanted) {
    const lower = wanted.toLowerCase();
    org = orgs.find((o) => o.alias.toLowerCase() === lower || o.username.toLowerCase() === lower);
    if (!org) throw new WidgetOrgError("org-not-found", `No authenticated org named "${wanted}"`);
  } else {
    org = orgs.find((o) => o.isDefaultUsername);
    if (!org) throw new WidgetOrgError("no-org", "No default org is set");
  }

  const metadata = await getAllOrgMetadata();
  const target = org.alias || org.username;
  return { org, target, label: metadata[org.username]?.label || target };
}

/** Classify any thrown value so a widget can show the right empty state. */
export function classifyWidgetError(error: unknown): WidgetErrorKind {
  if (error instanceof WidgetOrgError) return error.kind;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (
    /expired access\/refresh token|invalid_grant|INVALID_SESSION_ID|RefreshTokenAuthError|refresh token/i.test(text)
  ) {
    return "auth-expired";
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|socket hang up|timed out/i.test(text)) {
    return "offline";
  }
  return "other";
}

/** Title and subtitle for a Widget.EmptyState describing a failure. */
export function describeWidgetError(error: unknown, preferredOrg?: string): { title: string; subtitle: string } {
  switch (classifyWidgetError(error)) {
    case "no-org":
      return {
        title: "No default org",
        subtitle: "Set one in Manage Salesforce Orgs, or pick an org in widget settings",
      };
    case "org-not-found":
      return {
        title: `Org "${preferredOrg?.trim() ?? ""}" not found`,
        subtitle: "Check the org alias in widget settings",
      };
    case "auth-expired":
      return { title: "Org login expired", subtitle: "Log in again from Manage Salesforce Orgs" };
    case "offline":
      return { title: "Can't reach Salesforce", subtitle: "Check your connection" };
    default:
      return { title: "Couldn't load", subtitle: error instanceof Error ? error.message : String(error) };
  }
}

/** Run a widget action, showing a failure toast instead of an error card if it throws. */
export async function runWidgetAction(failureTitle: string, action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    await showToast({
      style: Toast.Style.Failure,
      title: failureTitle,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Open the Manage Salesforce Orgs command, the fix for most widget error states. */
export function openManageOrgs(): Promise<void> {
  return runWidgetAction("Couldn't open Manage Salesforce Orgs", () =>
    launchCommand({ name: "list-orgs", type: LaunchType.UserInitiated }),
  );
}
