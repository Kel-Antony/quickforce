import { Cache, LocalStorage } from "@raycast/api";
import type { Connection } from "@salesforce/core";
import { getConnection, getEnhancedOrgDetails } from "./sfdx";
import { withTimeout } from "./utils";
import { classifyWidgetError, resolveWidgetOrg, WidgetOrg } from "./widget-org";

/**
 * Shared plumbing for the Raycast AI tools in src/tools: pick the org, label every answer with it, and
 * turn failures into short messages the model can pass on. All tools here only read.
 */

/** Every tool answer names the org it came from, so the AI can say which org it answered from. */
export interface ToolOrgInfo {
  /** The user's label for the org, else its alias, else its username. */
  org: string;
  username: string;
  /** "Production", "Sandbox", "Developer Edition" or "Scratch Org"; "Unknown" when it couldn't be read. */
  orgType: string;
  instanceUrl: string;
}

const ORG_TYPE_KEY_PREFIX = "org-type:";
const ORG_TYPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const QUERY_TIMEOUT_MS = 20_000;

/** Org type, cached per username for a week (`org-type:<username>`), since it practically never changes. */
async function getOrgType(target: string, username: string): Promise<string> {
  const key = `${ORG_TYPE_KEY_PREFIX}${username}`;
  try {
    const cached = await LocalStorage.getItem<string>(key);
    if (cached) {
      const parsed = JSON.parse(cached) as { value?: string; fetchedAt?: number };
      if (parsed.value && parsed.fetchedAt && Date.now() - parsed.fetchedAt < ORG_TYPE_TTL_MS) return parsed.value;
    }
  } catch {
    // Unreadable cache entry: fetch again.
  }
  try {
    const details = await getEnhancedOrgDetails(target);
    const value = details.orgType ?? "Unknown";
    await LocalStorage.setItem(key, JSON.stringify({ value, fetchedAt: Date.now() }));
    return value;
  } catch {
    return "Unknown";
  }
}

/** Plain-language error for the model, e.g. "Login expired for org X; log in again in Manage Salesforce Orgs". */
export function toolErrorMessage(error: unknown, orgName?: string): string {
  const org = orgName ? ` "${orgName}"` : "";
  const message = error instanceof Error ? error.message : String(error);
  switch (classifyWidgetError(error)) {
    case "no-org":
      return "No default Salesforce org is set. Name an org, or set a default in QuickForce's Manage Salesforce Orgs.";
    case "org-not-found":
      return `${message}. Call list-orgs to see the orgs that are logged in.`;
    case "auth-expired":
      return `The login for org${org} has expired. Log in again from QuickForce's Manage Salesforce Orgs.`;
    case "offline":
      return `Couldn't reach Salesforce for org${org}: check the internet connection. (${message})`;
    default:
      return message;
  }
}

/**
 * Resolve the org (blank = the sf CLI default org), run `fn` with it, and return `{ ...orgInfo, ...result }`.
 * Errors are rethrown with a message the model can relay.
 */
export async function withToolOrg<T extends object>(
  orgInput: string | undefined,
  fn: (org: WidgetOrg, conn: Connection) => Promise<T>,
): Promise<ToolOrgInfo & T> {
  let resolved: WidgetOrg | undefined;
  try {
    resolved = await resolveWidgetOrg(orgInput);
    const conn = await getConnection(resolved.target);
    const [orgType, result] = await Promise.all([
      getOrgType(resolved.target, resolved.org.username),
      withTimeout(fn(resolved, conn), QUERY_TIMEOUT_MS, "Salesforce request"),
    ]);
    return {
      org: resolved.label,
      username: resolved.org.username,
      orgType,
      instanceUrl: resolved.org.instanceUrl,
      ...result,
    };
  } catch (error) {
    throw new Error(toolErrorMessage(error, resolved?.label ?? orgInput));
  }
}

/** Salesforce's own error code and message, e.g. "INVALID_FIELD: No such column 'Foo' on entity 'Account'". */
export function salesforceErrorText(error: unknown): string {
  if (error && typeof error === "object") {
    const { errorCode, message } = error as { errorCode?: unknown; message?: unknown };
    const text = typeof message === "string" ? message : String(error);
    return typeof errorCode === "string" && !text.startsWith(errorCode) ? `${errorCode}: ${text}` : text;
  }
  return String(error);
}

// ---------- Query results ----------

export const MAX_ROWS = 200;
const MAX_TEXT = 500;

/** Cut long text so a few rich-text fields can't flood the model's context. */
export function truncateValue(value: unknown): unknown {
  if (typeof value === "string" && value.length > MAX_TEXT) {
    return `${value.slice(0, MAX_TEXT)}… (${value.length} characters)`;
  }
  return value;
}

/**
 * Flatten a SOQL record: drop `attributes`, turn `Owner: { Name }` into `"Owner.Name"`, and list child
 * subquery rows as arrays of flattened records.
 */
export function flattenRecord(record: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "attributes") continue;
    const name = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = value as Record<string, unknown>;
      if (Array.isArray(nested.records)) {
        out[name] = (nested.records as Record<string, unknown>[]).slice(0, 20).map((r) => flattenRecord(r));
      } else {
        Object.assign(out, flattenRecord(nested, name));
      }
    } else {
      out[name] = truncateValue(value);
    }
  }
  return out;
}

/** Remove parenthesised parts (subqueries, function calls) so checks only see the outer query. */
function outerQuery(soql: string): string {
  let text = soql;
  let previous = "";
  while (previous !== text) {
    previous = text;
    text = text.replace(/\([^()]*\)/g, " ");
  }
  return text;
}

/**
 * Check a query is a single read-only SELECT and add `LIMIT 200` when the outer query has no LIMIT.
 * Throws with a message for the model otherwise.
 */
export function prepareReadOnlyQuery(soql: string): string {
  const query = soql.trim().replace(/;+\s*$/, "");
  if (!/^select\s/i.test(query)) throw new Error("Only SELECT queries are allowed.");
  if (query.includes(";")) throw new Error("Send one query at a time, without semicolons.");
  const outer = outerQuery(query);
  if (/\bfor\s+(update|view|reference)\b/i.test(outer)) {
    throw new Error("FOR UPDATE, FOR VIEW and FOR REFERENCE aren't allowed: queries here only read.");
  }
  if (/\blimit\s+\d+/i.test(outer) || /\boffset\s+\d+/i.test(outer)) return query;
  return `${query} LIMIT ${MAX_ROWS}`;
}

// ---------- Describe cache ----------

const describeCache = new Cache({ namespace: "ai-describe" });
const DESCRIBE_TTL_MS = 24 * 60 * 60 * 1000;

/** Cached JSON per key for 24 hours, in Raycast's Cache (not LocalStorage: describes are large). */
export async function cachedJson<T>(key: string, load: () => Promise<T>): Promise<T> {
  const raw = describeCache.get(key);
  if (raw) {
    try {
      const entry = JSON.parse(raw) as { fetchedAt: number; value: T };
      if (Date.now() - entry.fetchedAt < DESCRIBE_TTL_MS) return entry.value;
    } catch {
      // Ignore a broken entry.
    }
  }
  const value = await load();
  describeCache.set(key, JSON.stringify({ fetchedAt: Date.now(), value }));
  return value;
}

export interface ObjectSummary {
  name: string;
  label: string;
  labelPlural: string;
  keyPrefix: string | null;
  custom: boolean;
  queryable: boolean;
}

/** Every object in the org (global describe), cached per username for 24 hours. */
export async function getObjectList(org: WidgetOrg, conn: Connection): Promise<ObjectSummary[]> {
  return cachedJson(`global:${org.org.username}`, async () => {
    const result = await conn.describeGlobal();
    return result.sobjects.map((s) => ({
      name: s.name,
      label: s.label,
      labelPlural: s.labelPlural,
      keyPrefix: s.keyPrefix ?? null,
      custom: s.custom,
      queryable: s.queryable,
    }));
  });
}

export interface FieldSummary {
  name: string;
  label: string;
  type: string;
  length?: number;
  required?: boolean;
  custom?: boolean;
  referenceTo?: string[];
  relationshipName?: string;
  picklistValues?: string[];
  formula?: boolean;
  helpText?: string;
}

export interface ObjectDescription {
  name: string;
  label: string;
  keyPrefix: string | null;
  fields: FieldSummary[];
  childRelationships: { relationshipName: string; childObject: string; field: string }[];
}

/** One object's fields and child relationships, trimmed to what helps write SOQL. Cached 24 hours. */
export async function describeObject(org: WidgetOrg, conn: Connection, objectName: string): Promise<ObjectDescription> {
  return cachedJson(`describe:${org.org.username}:${objectName.toLowerCase()}`, async () => {
    const d = await conn.describe(objectName);
    return {
      name: d.name,
      label: d.label,
      keyPrefix: d.keyPrefix ?? null,
      fields: d.fields.map((f) => {
        const field: FieldSummary = { name: f.name, label: f.label, type: f.type };
        if (f.type === "string" || f.type === "textarea") field.length = f.length;
        if (!f.nillable && f.createable && !f.defaultedOnCreate) field.required = true;
        if (f.custom) field.custom = true;
        if (f.referenceTo && f.referenceTo.length > 0) field.referenceTo = f.referenceTo as string[];
        if (f.relationshipName) field.relationshipName = f.relationshipName;
        if (f.calculated) field.formula = true;
        if (f.inlineHelpText) field.helpText = f.inlineHelpText;
        const active = (f.picklistValues ?? []).filter((p) => p.active).map((p) => p.value);
        if (active.length > 0) field.picklistValues = active.slice(0, 50);
        return field;
      }),
      childRelationships: (d.childRelationships ?? [])
        .filter((c) => c.relationshipName)
        .map((c) => ({ relationshipName: c.relationshipName as string, childObject: c.childSObject, field: c.field })),
    };
  });
}
