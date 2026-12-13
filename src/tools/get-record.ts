import { getObjectList, salesforceErrorText, truncateValue, withToolOrg } from "../lib/ai-tools";
import { isSalesforceId } from "../lib/sfdx";

type Input = {
  /** A 15- or 18-character Salesforce record ID, or a Lightning record URL containing one. */
  recordId: string;
  /** Org alias, username or label from list-orgs. Leave empty for the user's default org. */
  org?: string;
};

const SYSTEM_FIELDS = new Set(["attributes", "IsDeleted", "SystemModstamp", "LastViewedDate", "LastReferencedDate"]);

/**
 * Get one record by ID with all its non-empty fields. The object is worked out from the ID's prefix, so it also
 * answers "what is this ID?". Returns a link to open the record in Salesforce.
 */
export default async function tool(input: Input) {
  const id = input.recordId
    .match(/\b[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?\b/g)
    ?.find((m) => isSalesforceId(m) && /\d/.test(m));
  if (!id) throw new Error("That doesn't look like a Salesforce record ID (15 or 18 letters and digits).");
  return withToolOrg(input.org, async (org, conn) => {
    const prefix = id.slice(0, 3);
    const object = (await getObjectList(org, conn)).find((o) => o.keyPrefix === prefix);
    if (!object) throw new Error(`No object in this org uses the ID prefix ${prefix}.`);
    let record: Record<string, unknown>;
    try {
      record = (await conn.sobject(object.name).retrieve(id)) as unknown as Record<string, unknown>;
    } catch (error) {
      throw new Error(`Couldn't read ${object.label} ${id}: ${salesforceErrorText(error)}`);
    }
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (SYSTEM_FIELDS.has(key) || value === null || value === "" || typeof value === "object") continue;
      fields[key] = truncateValue(value);
    }
    return {
      object: object.name,
      objectLabel: object.label,
      id,
      url: `${org.org.instanceUrl}/lightning/r/${object.name}/${id}/view`,
      fields,
    };
  });
}
