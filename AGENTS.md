# QuickForce: guide for agents

Read this before changing anything. It explains how the extension actually works, what depends on what, and what has already been tried. If something here no longer matches the code, trust the code and update this file in the same change.

## 1. What this is

QuickForce is a Raycast extension for Salesforce ("QuickForce - Salesforce Toolkit", slug `quickforce-salesforce-toolkit`, author `kelant`). It's live in the Raycast Store. It's TypeScript and React on the Raycast API, and it runs on macOS and Windows (Windows was off from 2026-12-14 until the sf CLI fix in section 12 was tested, and back on the same day).

- **Repo:** https://github.com/Kel-Antony/quickforce (owner Kel-Antony). Work on branches and open PRs into `main`.
- **Store copy:** `extensions/quickforce-salesforce-toolkit` in `raycast/extensions`. Raycast staff sometimes commit to it directly (dependency and security bumps, description rewrites). Run `npx ray pull-contributions` before every publish, or their changes get overwritten.
- **Users:** Salesforce developers and admins first. More recently also everyday users (sales, service, managers) through widgets.
- **Tests:** there are none. Verify by hand with `npm run build`, `npm run lint` and a real org (section 10).

## 2. Rules that keep things from breaking

1. **Sign-in goes only through the Salesforce CLI's stored logins** (section 3). Never ask for, store or log passwords, access tokens or session IDs. Never add another way to sign in without the owner agreeing.
2. **All Salesforce access lives in `src/lib/`.** Commands and widgets call the helpers there. New queries go in a `src/lib/<feature>.ts` file, not inside components.
3. **Run the `sf` CLI only through `sfCli()` in `sfdx.ts`.** It uses `execFile` with an argument array, so input never goes through a shell. Never build shell strings.
4. **Escape everything that goes into SOQL or SOSL.** Use `escapeSoqlString`, `escapeSoqlLike` or `escapeSoslSearchTerm`, and check IDs with `isSalesforceId`. These helpers are private to `sfdx.ts`, so export them before using them elsewhere instead of copying them.
5. **Ask before anything that changes Salesforce data.** Every user action that writes (freeze, deactivate, reset password, Login As, logout) asks with `confirmAlert` first. Keep that for new ones.
6. **Don't change what's stored in LocalStorage** (key names or value shapes, section 6) without a migration. Users already have data saved in the old format.
7. **Keep Windows working:** use `cmdShortcut()` or `platformShortcut()` for keyboard shortcuts, not macOS-only modifiers, and run the CLI only through `sfCli()` (section 12).
8. **Before saying a change is done:** run `npm run build` and `npm run lint`, both must pass, and run Prettier (`printWidth` 120). Test against a dev org or sandbox, never production.
9. **Don't commit** `raycast-env.d.ts` (generated), `node_modules`, or `planning/` (internal notes).

## 3. Sign-in and org identity: how it really works

QuickForce has **no login of its own**. It reads and reuses the orgs the **Salesforce CLI** (`sf`) has already signed in to.

- **Where logins live:**
  - `~/.sfdx/<username>.json`: one file per org, holding encrypted tokens and the instance URL.
  - `~/.sfdx/alias.json`: alias → username. One username can have several aliases.
  - `~/.sf/config.json`: global settings, including `target-org`, the default org.
- **Who reads them:**
  - `@salesforce/core` (`AuthInfo`, `Org`, `StateAggregator`) reads these files directly; no CLI process involved.
  - `Org.refreshAuth()` refreshes expired access tokens with the stored refresh token and writes them back. When the refresh token itself has expired, every call fails with `expired access/refresh token`, and the user must sign in again.
- **Adding an org (Add Org form, opened from Manage Salesforce Orgs)** runs `sf org login web --instance-url <url> --alias <alias> --json`. That opens the browser sign-in, and the CLI saves the login. Afterwards QuickForce saves its own display settings (label, color, section, "Open To") against the username. Non-developers never type a command, **but the Salesforce CLI must be installed**. When it can't be found, `resolveSf` throws `SfCliNotFoundError`, and Add Org shows a "Salesforce CLI Not Installed" toast with a download action (`SALESFORCE_CLI_INSTALL_URL`).
  - Allowed login hosts: `login.salesforce.com`, `test.salesforce.com`, or `*.my.salesforce.com` (custom).
- **Listing orgs (`listOrgs()`):**
  - `AuthInfo.listAllAuthorizations()` provides the list. It includes orgs whose login has expired, with no status.
  - The default org comes from `target-org`, read in-process with `ConfigAggregator` (env var, then local project config, then global config, the same as `sf config get target-org`). No CLI process is started. The cached aggregator is cleared first so a new default is picked up.
  - `target-org` may be a username or an alias; `findDefaultUsername` resolves either to the username.
  - Each org comes back as `{ alias, username, orgId, instanceUrl, isDefaultUsername, isScratchOrg }`. `isScratchOrg` comes from the auth file (true when it has a Dev Hub username) and is undefined when the auth file couldn't be read.
  - `alias` is the **first** alias, **or the username when there is no alias**. So `org.alias || org.username` is just `org.alias`. Code still writes it that way for clarity.
- **The "target" string:** every helper takes `usernameOrAlias`. Commands and widgets pass `org.alias || org.username`. `getConnection()` caches connections per process under that exact string.
- **Setting the default:** the "Set as Default Org" action runs `sf config set target-org <username> --global`, falling back to the same command without `--global`.
- **Logout:** runs `sf org logout -o <alias> --no-prompt`.

## 4. Two different ways "open in Salesforce" works

| Way                                                                                     | Used by                                                                                                                                                                                                                                         | Logs the user in?                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Frontdoor bridge:** `openOrg()` and `openOrgToPage(target, page, customPath)`         | Manage Orgs (open, Setup, Developer Console, home, custom "Open To" path), Setup Quick Links, Manage Users (open user, Login As), widget actions, "Open in Salesforce" in Search Records and Create Record → Recent Records (`openRecordInOrg`) | **Yes.** It starts a one-time local web server on `127.0.0.1` with a random path. That page posts the access token to `<instance>/secur/frontdoor.jsp`, then shuts down (15-second timeout). Nothing is written to disk. `sanitizeSalesforceRetUrl` only lets same-site paths through as `retURL`. |
| **Plain URL:** `Action.OpenInBrowser` to `<instanceUrl>/lightning/r/<Object>/<Id>/view` | "Copy URL" in Search Records and Create Record, Org Details "Open Instance URL", Quicklinks                                                                                                                                                     | **No.** It only works if the browser already has a session for that org.                                                                                                                                                                                                                           |

For anything a user clicks to open a page, prefer the frontdoor bridge. Plain URLs are fine for "Copy URL" and Quicklinks.

## 5. Data layer: `src/lib/sfdx.ts`

Two ways to reach Salesforce:

- **`getConnection(target)`** returns a jsforce `Connection` through `Org.create` and `refreshAuth`, cached per process. Use it for all data: `conn.query`, `conn.tooling.query`, `conn.request` (REST), `conn.search` (SOSL) and `conn.sobject(x).create/update/describe`. It's fast and doesn't start a process.
- **`sfCli(args)`** starts the CLI. Only for things the API can't do: login, logout, setting the default org, and the installed packages list.

| Area        | Functions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | How                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Orgs        | `listOrgs`, `openOrg`, `openOrgToPage`, `openRecordInOrg`, `logoutOrg`, `loginOrg`, `setAsDefaultOrg`, `addToRecentOrgs`/`getRecentOrgs`                                                                                                                                                                                                                                                                                                                                                                                               | AuthInfo, CLI, bridge, LocalStorage |
| Org info    | `getOrgDetails`, `getEnhancedOrgDetails` (edition, org type), `getCurrentUserInfo`, `getOrgLimits` (`/limits`), `getInstalledPackages` (CLI), `getScratchOrgExpiration` (AuthInfo field)                                                                                                                                                                                                                                                                                                                                               | Connection, CLI                     |
| Data        | `runSOQL`, `searchSalesforce` (SOSL over Account, Contact, Opportunity, Lead, Case), `createRecord`, `getPicklistValues` (describe, cached 24h)                                                                                                                                                                                                                                                                                                                                                                                        | Connection                          |
| Users       | `searchUsers` (blank search lists 50 recently active and 25 inactive standard users), `getUserLoginHistory` (last 20), `toggleUserFreeze` (UserLogin.IsFrozen), `toggleUserActive`, `resetUserPassword` (anonymous Apex `System.resetPassword(id, true)`: Salesforce emails the user a reset link; needs Author Apex. `UserPreferencesResetPasswordOnLogin` doesn't exist, which broke reset from the first release until 2026-12-13. Never use REST `DELETE /sobjects/User/{id}/password`: it returns the new password to the caller) | Connection                          |
| Local state | org metadata, query history and favorites, Setup page recents and pins, recent created records                                                                                                                                                                                                                                                                                                                                                                                                                                         | LocalStorage                        |

**How errors work:**

- Most helpers re-throw as `new Error("Failed to …: <message>")`. `runSOQL` throws `"Query failed: …"`. That **drops jsforce's `errorCode`**, so code that needs the error code (such as `INSUFFICIENT_ACCESS`) must call `getConnection` and query directly. The widgets do this.
- `getUserLoginHistory` and `getPicklistValues` swallow errors and return empty results.

**Org type detection** (`getEnhancedOrgDetails`): "Sandbox" when `Organization.IsSandbox`, "Scratch Org" when the instance URL contains `.scratch.`, "Developer Edition" when `OrganizationType` is `Developer Edition`, otherwise "Production". Only Org Details shows `orgType`.

## 6. Local data (Raycast LocalStorage)

| Key                                         | Shape                                                           | Keyed by     | Written by                                                                 |
| ------------------------------------------- | --------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------- |
| `org-metadata`                              | `{ [username]: { label, color, section, openTo, customPath } }` | **username** | Add Org and Edit Org, both merge into the existing entry                   |
| `recent-orgs`                               | `username[]`, max 5                                             | username     | opening an org in Manage Orgs                                              |
| `scratch-expirations`                       | `{ [username]: ISO date }`                                      | username     | Manage Orgs, for orgs with `isScratchOrg` or in the "Scratch Orgs" section |
| `soql-query-history`                        | `SavedQuery[]`, max 50, `org` = alias                           | alias        | Run SOQL, saved after every successful run                                 |
| `soql-query-favorites`                      | `SavedQuery[]`                                                  | alias        | Run SOQL favorites                                                         |
| `recent-setup-pages` / `pinned-setup-pages` | page IDs                                                        | none         | Setup Quick Links                                                          |
| `recent-created-records`                    | `{ id, objectType, name, org(alias), createdAt }[]`, max 20     | alias        | Create Record                                                              |
| `picklist-cache`                            | `{ "<alias>:<Object>": { fetchedAt, fields } }`                 | alias        | Create Record                                                              |
| `org-health:instance:<username>`            | `{ instance, fetchedAt }`, 7-day TTL                            | username     | Org Health widget                                                          |
| `current-user-id:<username>`                | Salesforce user ID                                              | username     | `getCurrentUserId` (My Day, Pending Approvals)                             |
| `my-day:closed-status:<username>`           | `{ value, fetchedAt }`, 7-day TTL, Task status API name         | username     | My Day, on Mark Complete only                                              |
| `org-type:<username>`                       | `{ value, fetchedAt }`, 7-day TTL, e.g. "Developer Edition"     | username     | AI tools (`withToolOrg`)                                                   |

Raycast `Cache` namespace `ai-describe` holds the AI tools' global describe and object describes (`global:<username>`, `describe3:<username>:<object>`) for 24 hours. Bump the `describeN` prefix when the cached shape changes, so old entries aren't reused. It's a cache, not LocalStorage, because describes are large.

Some entries are keyed by username and some by alias. If a user renames an alias, their query history, recent records and picklist cache no longer match that org. Use **username** for anything new.

## 7. Commands

All are `view` commands except the menu bar. Several screens are shared: Manage Orgs pushes Org Details and the SOQL form, and Add Org and Edit Org are pushed forms, not commands.

- **Manage Salesforce Orgs** (`list-orgs.tsx`)
  - Lists every org. Recently opened orgs (up to 5) come first, then orgs grouped by their **section** (the user's own setting; "Miscellaneous Orgs" by default).
  - Shows labels, colors, a "Default" tag, the instance name, and scratch expiry tags.
  - Actions: Open (uses the org's "Open To" setting), Open Home/Setup/Developer Console, copy username/ID/URL, View Org Details, Run Query (prefilled org), Set as Default, Edit, Add New Org, Refresh, Logout (asks first).
  - The add and edit forms are `add-org.tsx` and `edit-org.tsx`.
- **Org Details** (`org-details.tsx`, pushed): edition and type, a limits dashboard (6 key limits, colored green below 70%, orange at 70% or more, red at 90% or more), current user, and installed packages. All four sections load at the same time with `Promise.allSettled`, so one failure doesn't block the rest.
- **Run SOQL Query** (`run-soql.tsx`)
  - A form with an org dropdown, a saved-query picker and the query text. Results open in a list with a detail pane.
  - Results actions: copy JSON or ID, CSV export to Downloads (with formula-injection escaping), copy CSV, save to favorites with a label.
  - History is saved automatically. `SoqlForm` is exported so Manage Orgs can open it with an org already selected.
- **Search Records** (`search-records.tsx`): SOSL search after 2 or more characters. Takes an optional `query` argument. "Open in Salesforce" goes through the frontdoor (`openRecordInOrg`); Copy URL and Quicklinks use the plain URL.
- **Manage Users** (`user-lookup.tsx`)
  - A blank search lists recently active and inactive users.
  - Detail view shows login history. Actions:
    - open in Setup (frontdoor)
    - **Login As** through `servlet.su` (active users only; the org must allow it)
    - freeze or unfreeze
    - activate or deactivate
    - reset password
    - copy ID, username or email

    The actions that change something ask first.

  - Takes an optional `query` argument.
- **Setup Quick Access** (`setup-quick-links.tsx`): 34 Setup pages in 10 categories, hard-coded in `SETUP_PAGES`, with recents and pins. Pages open through the frontdoor; Quicklinks are supported.
- **Create Record** (`quick-record-creator.tsx`): Lead, Contact, Account, Opportunity, Case and Task, with fixed fields. Picklist values come from the live org's describe, falling back to built-in values. Recent records are remembered.
- **Pending Approvals** (`pending-approvals.tsx`): approval requests waiting on the user or their queues, with an org dropdown. Approve, Reject, and "with Comment" versions that push a form (a comment is required to reject from the form). Every decision asks first. Accepts a launch context `{ org, workitemId, action }` from the widget and opens the form for that item.
- **Org Limits in Menu Bar** (`menu-bar-limits.tsx`): off until enabled, with no background refresh. Shows the default org's API usage % in the menu bar title and 4 limits in the menu.

**Shared org picker** (`org-dropdown.tsx`):

- `useDefaultOrgSelection(initialOrg)` starts on the default org and follows it if it changes.
- `useOrgOptions()` provides the options: value = alias, title = the user's label, icon = a cloud in the org's color.
- `OrgListDropdown` is the search-bar dropdown that uses them.

## 8. Widgets (Raycast API 2.16+)

The manifest has a `widgets` array; files are `src/widgets/<name>.tsx`. Current widgets:

- **`org-health`**: `Widget.Gauges` rings: a Trust alert (incidents and maintenance) first when there is one, then failed Apex jobs from the last 24 hours, daily API requests, Setup changes made today, data storage and file storage (from REST `/limits`). Rings are ranked by severity (`Severity` and `bySeverity` in the widget): critical (major incident, failed jobs, a limit at 90%+), then warning (minor incident, maintenance under way, a limit at 70%+, jobs that couldn't be checked), then info (maintenance within 48 hours, Setup changes today), then normal. Ties keep the order Trust, API, jobs, Setup changes, data, file. A small card pages through only four rings, so this keeps the worst ones on it. The Setup changes ring counts today's `SetupAuditTrail` rows (with the filter below) and opens View Setup Audit Trail; it is left out when the audit trail can't be read. Usage rings are blue, orange from 70%, red from 90%. `getOrgHealth` throws only when connecting fails or both the jobs and limits fail; otherwise it returns `jobsError` or no `limits`. It asks Trust independently of the org (the instance name is cached), and when it throws it throws `OrgHealthUnavailableError` carrying the Trust alerts, with the original error in `orgError`. So during a real Salesforce outage the card shows the incident ring plus an "Org unreachable" ring, instead of only an error. When it's stale, a fresh Trust answer replaces the saved one. After an offline refresh the last readings stay, marked stale. Files: `src/lib/org-health.ts` and `src/lib/trust.ts`.
- A **Recent Changes** widget (Setup Audit Trail and deploys as a timeline of tiles) was removed on 2026-12-13: it was niche and its long titles fit no card. Its count lives on as the Org Health ring above.
- **`my-day`**: the user's open Tasks due today or earlier and Events running today (all-day and multi-day included). File: `src/lib/my-day.ts`. Layout: **rows**, one per item: a ring or dot icon (red ring overdue, blue dot event, orange ring high priority today, grey ring today) and the time or lateness ("2d late", "16:00") as the accessory. **Mark Complete** sets `Task.Status` to the org's closed status API name.
- **`pinned-report`**: runs a report through the Analytics REST API (`/analytics/reports/<id>?includeDetails=false`) and shows grand totals and top first-level groups. File: `src/lib/reports.ts`. Template: `Widget.Stats`, which has **no card title**, so the `label` preference names the first stat. Preferences `report` (ID or link) and `label`.
- **`approvals`**: classic `ProcessInstanceWorkitem` items for the user and their queues, plus Flow `ApprovalWorkItem` items with `Status = 'Assigned'` (skipped quietly if the object is missing). File: `src/lib/approvals.ts`, shared with the Pending Approvals command. Layout: **rows**: a checklist icon coloured by object type (`approvalIcon`), the record name, and how long it has waited as the accessory. A Case's approval name is its CaseNumber, so `getPendingApprovals` looks up the Subject and keeps the number in `recordNumber` (best effort). The command's comment form, opened from the widget, waits for a fetch made in that run, because the cached list can be stale. Approve/Reject call `POST /process/approvals` and only accept `04i` work item IDs; Flow items can only be opened.

- **`my-cases`**: the user's open Cases, ordered breached milestone, escalated (or milestone due within 2 hours), High priority, then oldest. File: `src/lib/my-cases.ts`. Layout: **rows** with a speech-bubble icon (the "important" bubble when breached or escalated): red when a milestone is breached, orange for escalated or due soon, grey otherwise; the accessory is time left on the next milestone or the case's age. Milestones come from `CaseMilestone` in a second query and are skipped quietly when it fails (orgs without Entitlements). **Close Case** sets the first `CaseStatus` with `IsClosed = true`, looked up only in the action.
- **`my-deals`**: the user's open Opportunities with `CloseDate <= THIS_MONTH` (past due included), most overdue first, plus a `COUNT()` for the "N more" row. File: `src/lib/my-deals.ts`. Layout: **rows** with a coins icon: red past due, blue closing within 7 days, grey later; the accessory is the short amount. Uses `CurrencyIsoCode` and retries without it in single-currency orgs (that path is untested). **Push Close Date 1 Week** moves the date to the later of today and the close date, plus 7 days.

All have `interval: "15m"` and an `org` text preference (blank = the default org).

**Shared helpers in `src/lib/widget-org.ts`:**

- `resolveWidgetOrg(pref)` returns `{ org, target, label }`, or throws `no-org` / `org-not-found`. It matches, ignoring case, the first alias or username, then any alias, then a QuickForce label (a label shared by several orgs is refused). The AI tools use it too, and they return the label as `org`, so the label must resolve.
- `classifyWidgetError` and `describeWidgetError` map errors to `auth-expired`, `offline` (timeouts count as offline) or `other`.
- `runWidgetAction` shows a toast when a click fails.
- `openManageOrgs` launches `list-orgs`.
- `getCurrentUserId(target, username)` returns the signed-in user's ID, cached per username.

`withTimeout` and `TimeoutError` live in `src/lib/utils.ts`. The timeout message contains "ETIMEDOUT", so `classifyWidgetError` treats it as offline; check `instanceof TimeoutError` to tell a slow query apart.

**How widgets run, and what that means for the code:**

- Every run starts from scratch and must finish within 30 seconds. It's complete on the first render with `isLoading={false}`, so pass `useCachedPromise`'s `isLoading` through, and use `onError: () => undefined` so a background run doesn't show toasts.
- Nothing may change when a widget loads. Raycast's preview in Manage Widgets runs it too. Writes (Mark Complete, Approve, Reject) happen only in a click action, after `confirmAlert`, then call `revalidate()` so the card updates.
- `confirmAlert`, `showToast` and `launchCommand` work **only inside actions**; during a render run they throw. `launchCommand` can pass `context` to a view command, which is how a widget gets a form (the comment form in Pending Approvals).
- Salesforce rejects a semi-join sub-select combined with `OR` ("Semi join sub-selects are not allowed with the 'OR' operator"). Query the IDs first, then use `IN (...)`.
- Actions allowed: callbacks, `OpenInBrowser`, `CopyToClipboard`, `Submenu`. **Not** `Push`, forms or `PickDate`. Every item with actions needs a stable unique `id`.
- **Layout matters a lot.** In rows layout the card is always split into columns of three (two columns at half width, three from three-quarters), so each row is narrow whatever the card's width. Long text there gets cut to a few characters. Rows work when the title is short (cut to 40 characters) and the detail is a short accessory such as a time, with a colored icon carrying the status; that's the look of Raycast's own Calendar card and what My Day and Approvals use. On a small card rows show three items, tiles only one. Use **tiles** for sentence-like titles.
- **Right-clicking a card that shows several rows opens the card's menu, not the row's** (tested 2026-12-13). A row's own actions appear only when it is the only item on the visible page, and clicking a row runs just its first action. So every widget with row actions repeats them in its card menu as `ActionPanel.Submenu`s with one entry per visible row (Close Case, Push Close Date, Mark Complete, Approve and Reject). Keep that for new row actions.
- **Give each widget its own icon shape** (My Day rings and dots, My Cases speech bubbles, My Deals coins, Approvals checklists). Launcher cards have no title, so the icon shape is how people tell the cards apart; colour carries status. Use Raycast's built-in icons: Salesforce's SLDS icons are CC BY-ND and only white glyphs, so their coloured squares can't be reproduced. The design mockup is the artifact "QuickForce widget redesign".
- `listOrgs()` reads only local files (no CLI process), so each refresh mostly pays for the queries.

**Found by testing against a real org (Developer Edition, 2026-12-13):**

- Most `SetupAuditTrail` rows are made by Salesforce itself: release tasks ("A Salesforce employee ran…"), changes from a hidden internal user (`CreatedBy.Name` is null) and Automated Process recalculations. The query filters them with `CreatedBy.Name != null AND CreatedBy.UserType != 'AutomatedProcess'`.
- `AsyncApexJob` with the job-type filter can be queried. `SELECT COUNT() FROM SetupAuditTrail WHERE CreatedDate = TODAY …` works too.
- Trust API at `api.status.salesforce.com/v1/instances/{key}/status`: public, needs no sign-in. Maintenances marked `fullyAvailable` are hidden, because they're noise.

## 8b. Raycast AI tools

`tools` in `package.json` maps each name to `src/tools/<name>.ts`; `ai.instructions` and `ai.evals` are there too. Each tool's `Input` type and JSDoc are what the model reads, so keep them precise. Users call them with `@quickforce` in Raycast AI.

- **Tools:** `list-orgs`, `search-objects`, `describe-object`, `run-soql` (also Tooling API), `search-records`, `get-record` (object from the ID prefix), `find-users`, `get-login-history`, `get-org-limits`, `get-failed-jobs`, `get-setup-changes`, `get-trust-status`.
- **Shared code:** `src/lib/ai-tools.ts`. `withToolOrg(org, fn)` resolves the org like widgets do (blank = default), connects, runs `fn` with a 20 s timeout and returns `{ org, username, userId, orgType, instanceUrl, ...result }`. `userId` is the signed-in user (cached `getCurrentUserId`), so the AI can answer "my" questions with `OwnerId`. Errors are rethrown as plain sentences (`toolErrorMessage`); query errors keep Salesforce's error code (`salesforceErrorText`), because the model needs it to fix the query.
- **Read tools:** `prepareReadOnlyQuery` accepts one `SELECT` only (no semicolons, no `FOR UPDATE/VIEW/REFERENCE`; these checks ignore quoted text, so `INCLUDES ('A;B')` works) and adds `LIMIT 200` when the outer query has no LIMIT or OFFSET, except to aggregate queries: `SELECT COUNT() … LIMIT n` returns at most n (checked on FlwDevOrg), so a LIMIT would cap counts at 200. A `COUNT()` query returns `{ count }`. Results are cut to 200 rows, text to 500 characters, child subqueries to 20 rows.
- `describe-object` leaves out platform noise (system fields such as `SystemModstamp`, and child relationships for sharing, history, feeds and files) unless a field filter is given, to keep the model's context small.
- `get-trust-status` throws "status is unknown (not all clear)" when status.salesforce.com can't be reached (`getOrgTrustAlerts` returns `trustError`), instead of an empty, all-clear list. It also doesn't connect to the org first, so it still answers during an outage (it uses the cached instance name).
- **Write tools:** `create-record`, `update-record`, `freeze-user` (freeze or unfreeze), `reset-password` (same `resetUserPassword` as Manage Users), and `open-in-salesforce` (frontdoor; no confirmation since it changes nothing). No deletes, deploys, Apex or permission changes.
  - **Protected objects** (`assertWritableObject`, from the 2026-12-14 review): create and update refuse users, permissions, sharing, licences and setup objects (`User*`, `*Permission*`, `*License*`, `*Share`, `Setup*`, `Auth*`, `Profile`, `Group`, `GroupMember`, `Organization` and others). Custom `__c` objects are always allowed. Without it, the AI could grant a permission set, or change a user's email and then reset their password.
  - **`open-in-salesforce` paths** must be `/lightning/...` with no `..`, `%` or backslash. Any same-site path used to be allowed, which let it open Login As (`/servlet/servlet.su`) or log the user out without a confirmation.
  - **Picklists:** describes keep every active value; `describe-object` shows the first 50 plus `picklistValueCount`. Writes accept only listed values even for unrestricted picklists (most standard ones are), so an AI typo can't save a junk value.
  - Each write tool exports `confirmation` and builds the same `plan(input)` for it and for the tool. Our confirmation never returns `undefined`: if the plan fails or the org is blocked, it still returns a confirmation that says so, and the tool then throws. Returning `undefined` would let a write run unconfirmed if the second plan succeeded.
  - `resolveWriteTarget` blocks production unless the extension preference `allowAiProductionChanges` (checkbox, off by default) is on. An org whose type couldn't be read ("Unknown") counts as production. The org row reads "⚠️ PRODUCTION: <label>" when allowed.
  - Field values arrive as text (`FieldValue[]`) and `convertFieldValues` checks the field exists and is createable/updateable, then converts booleans, numbers, dates, IDs and picklist values (case-insensitive match to the real value). Update confirmations show `old → new`.
  - **Raycast decides whether a confirmation is shown, not the extension.** Under the user's AI permission mode **Auto** (the default on paid plans), and with **Always Allow** or an always-allowed tool, Raycast runs the tool without showing it. In the 2026-12-13 Raycast AI test, create and update ran with no confirmation even though `confirmation` was built and exported. So the confirmation is a courtesy, and the real guard is in the tools: production is blocked in code (`resolveWriteTarget`), fields are checked, and nothing deletes. Don't rely on the confirmation for safety, and tell users to pick **Ask** if they want every change confirmed.
  - Freeze and reset refuse the signed-in user, and `resolveOneUser` refuses to guess between several matches.
  - Tested on FlwDevOrg 2026-12-13: create and update on a QF Test lead, every confirmation, the production block, open in Salesforce, freeze and unfreeze, and reset password (`LastPasswordChangeDate` set), on an ordinary test user. Salesforce refuses to freeze its built-in users (Security User: "You cannot edit this field").
- Tried in Raycast AI on 2026-12-13 (Pro account): all 7 TESTING.md prompts picked the right tool. That run found the COUNT() LIMIT bug and the "my" gap.
- **Evals** (`npx ray evals`, needs `npx ray login`): Raycast's AI answers each prompt, but tools never run: every tool the AI might call needs `mocks` in the eval, keyed by tool name, or the eval fails with "No mock data provided". Mocks are made-up data (package.json is published). A mock that's an array gets no output at all, which is why `list-orgs` returns `{ orgs }`. Give each object its own describe mock: the AI treats a wrong object's fields as an error. Every eval has a fallback `search-objects` mock because the AI sometimes calls it first. 14/14 passed three runs in a row on 2026-12-13.

## 9. Files at a glance

```
src/
  lib/sfdx.ts              all Salesforce access, the CLI, frontdoor, LocalStorage helpers
  lib/utils.ts             shortcuts (cmdShortcut/platformShortcut), color presets, formatDate,
                           formatRelativeTime, CSV, withTimeout/TimeoutError
  lib/widget-org.ts        widget org resolution and errors
  lib/org-health.ts        failed jobs, instance name, Trust alerts
  lib/trust.ts             Trust API fetch and parsing
  lib/my-day.ts            tasks, events, Mark Complete
  lib/reports.ts           report ID parsing, Analytics API run, stats
  lib/approvals.ts         pending approvals, approve/reject
  lib/my-cases.ts          open cases, milestones, close case
  lib/my-deals.ts          open opportunities this month, push close date
  lib/ai-tools.ts          AI tools: org envelope, errors, SOQL checks, describe cache, write checks
  list-orgs.tsx            Manage Salesforce Orgs (main hub)
  add-org.tsx              Add Org form (sf org login web)
  edit-org.tsx             Edit org display settings
  org-details.tsx          Org Details view
  org-dropdown.tsx         shared org picker hooks and dropdown
  run-soql.tsx             SOQL form, results, history
  search-records.tsx       SOSL search
  user-lookup.tsx          Manage Users
  setup-quick-links.tsx    Setup Quick Access
  quick-record-creator.tsx Create Record
  pending-approvals.tsx    Pending Approvals command
  menu-bar-limits.tsx      menu bar limits
  widgets/org-health.tsx, my-day.tsx, pinned-report.tsx, approvals.tsx,
                           my-cases.tsx, my-deals.tsx
  tools/*.ts               Raycast AI tools (section 8b)
assets/ (icon)   metadata/ (Store screenshots, 2000x1250)   media/screenshots/ (README images)
planning/        internal plans, not committed
```

## 10. Build, test, release

**Commands:**

- `npm ci` installs dependencies.
- `npm run build` compiles and typechecks, and regenerates `raycast-env.d.ts`, which holds the typed preferences such as `Preferences.Widgets.OrgHealth`.
- `npm run lint` runs ESLint and Prettier and validates the manifest and icons.
- `npm run dev` loads the extension into the user's Raycast in development mode. **Ask first**, because it changes their Raycast.

**Testing:**

- Use the owner's Developer Edition org, `FlwDevOrg`. Read-only queries are fine.
- Creating test data writes to the org, so ask first.
- Use `sf data query -o FlwDevOrg -q "…"` (add `-t` for Tooling) to check SOQL before using it in code.
- `@raycast/api` has no runtime outside Raycast. To run lib code under Node, bundle it with esbuild and point `@raycast/api` and `@salesforce/core` at a stub.

**CHANGELOG:** new entries go at the top as `## [Title] - {PR_MERGE_DATE}`. Raycast fills the date in when it merges. Once released, sections keep their real date.

**Publishing:**

`ray publish` copies **every file in the folder** (it ignores `.gitignore`; it skips only `.git`, `.github`, `node_modules` and `raycast-env.d.ts`) and refuses to run with uncommitted changes. Raycast doesn't allow agent files in the Store (`AGENTS.md`, `CLAUDE.md`, plans, notes), and its review bot fails the PR for them. So never publish from this checkout. Publish from a temporary worktree where they're removed:

1. Merge to `main`.
2. `git worktree add -B store-publish ../quickforce-publish main`, then in `../quickforce-publish`: `git rm -q AGENTS.md CLAUDE.md && git commit -m "Leave agent files out of the Store"` and `npm ci`.
3. In that worktree run `npx ray pull-contributions`. If it conflicts, keep our side (`git checkout --ours`) unless the Store change is new, then `git merge --continue`. Bring any real Store change back to `main` too.
4. In that worktree run `npm run publish`. This opens or updates the PR in `raycast/extensions`. Check its Greptile review and checks.
5. `git worktree remove ../quickforce-publish`. Keep the `store-publish` branch only if `main` needs its merge commits.

The first sign-in asks for GitHub access in a terminal (device code). If syncing the fork fails with "without `workflow` scope", click **Sync fork → Update branch** on `github.com/<you>/raycast-extensions` and run it again.

Store screenshots go in `metadata/`.

## 11. Known issues (not fixed; flag them, don't silently change behavior)

- **Windows:** on again (2026-12-14) after the CLI fix passed in Raycast for Windows (section 12). The widgets, the menu bar command and the AI tools haven't been tried there yet.
- **`runSOQL` hides Salesforce error codes** (section 5).
- **Scratch orgs signed in with `sf org login web`** (not created from a Dev Hub on this machine) have no `isScratchOrg` in their auth file, so they only get expiry tags when placed in the "Scratch Orgs" section, and then only if the auth file has an expiration date.

## 12. Making the sf CLI work on Windows

**Status:** fixed and tested on Windows, in Raycast for Windows too (2026-12-14, below). Windows is back in `platforms`.

### The problem

`sfCli()` runs the CLI with `execFile(sfPath, args)` and no shell (section 2, rule 3). On Windows that fails:

- **How the CLI installs:** every way of installing the Salesforce CLI on Windows puts a **`.cmd` file** on PATH, not an `.exe`:
  - The `.exe` installer (built by oclif) puts `sf.cmd` in `<Program Files>\sf\bin`. That file runs either an auto-updated copy at `%LOCALAPPDATA%\sf\client\bin\sf.cmd`, or `..\client\bin\node.exe ..\client\bin\run`.
  - `npm i -g @salesforce/cli` creates `%APPDATA%\npm\sf.cmd`, which runs `node_modules\@salesforce\cli\bin\run.js`.
- **Why Node can't run it:**
  - Without a shell, Node on Windows only looks for `.exe` and `.com` files, so `execFile("sf")` fails with `ENOENT`.
  - Running `sf.cmd` directly is refused with `EINVAL` unless `shell: true` is set. This changed in the April 2024 Node security releases (CVE-2024-27980, "BatBadBut").
  - **`shell: true` is not an option.** It sends the arguments through `cmd.exe`, which can't be escaped safely, and some arguments are user input (alias, login URL).
- **Also:** `SF_CANDIDATE_PATHS` only lists macOS and Linux locations.

### What broke on Windows (before the fix)

Everything that goes through `sfCli()`:

- **Add Org** (`sf org login web`). Worse, it now shows the **"Salesforce CLI Not Installed"** toast even when the CLI is installed, because the old `resolveSfPath` threw `SfCliNotFoundError` on `ENOENT`.
- **Logout** (`sf org logout`)
- **Set as Default Org** (`sf config set target-org`)
- **Installed packages** in Org Details (`sf package installed list`)

Most things should still work, because they go through `@salesforce/core` instead of the CLI: listing orgs, finding the default org (`ConfigAggregator`), all queries, search, user actions, Create Record, opening orgs (frontdoor bridge), and the widgets.

### The fix (in `sfdx.ts`, 2026-12-14)

`resolveSf()` returns `{ command, prefixArgs }` and caches it; `sfCli()` runs `execFile(command, [...prefixArgs, ...args], { windowsHide: true })`, never with a shell. macOS and Linux are unchanged (`prefixArgs` is empty). On Windows, `resolveWindowsSf()` looks for `sf.cmd` in this order: `%LOCALAPPDATA%\sf\client\bin` (the auto-updated copy, which `sf.cmd` itself prefers), `where.exe sf`, `%ProgramFiles%\sf\bin`, `%ProgramFiles(x86)%\sf\bin`, `%APPDATA%\npm`. From each it works out the real entry point and runs `node.exe --no-deprecation <run.js>`, as `sf.cmd` does:

- **Installer:** `<root>\bin\sf.cmd` → `<root>\client\bin\node.exe` and `run.js`. The updated copy has the same `client\bin` layout.
- **npm:** `<prefix>\sf.cmd` → `<prefix>\node_modules\@salesforce\cli\bin\run.js`, with `node.exe` from `where.exe node` or `%ProgramFiles%\nodejs`.

It checks files with `existsSync` instead of running `sf --version`, so finding the CLI costs nothing. If nothing is found it throws `SfCliNotFoundError`.

### Tested on Windows 11 (ARM64, x64 builds, in Parallels), 2026-12-14

With the official installer (CLI 2.161.16) and with `npm install -g @salesforce/cli` (each tested alone), and with a copy in `%LOCALAPPDATA%\sf\client` (picked first): the CLI runs, aliases containing `&` and quotes reach it as one argument and run nothing, and with no CLI the error is `SfCliNotFoundError`. Each call takes about 5 s in that VM (x64 emulation). macOS still works (installed packages from a Developer Edition org).

Note: Windows resets `ProgramFiles` for 64-bit programs, so to hide it in a test set `ProgramW6432` too.

### Raycast for Windows (2.16.2, Microsoft Store build), 2026-12-14

- **Raycast strips the environment.** Extensions get about 20 variables: `HOME`, `LOCALAPPDATA`, `PATH`, `TEMP` and Raycast's own, but **no `ProgramFiles`, `APPDATA`, `USERPROFILE` or `SystemRoot`**, and a short PATH without the CLI. That is why the first attempt said "Salesforce CLI Not Installed". `windowsFolders()` falls back to the standard folders (from `os.homedir()` and the system drive), and `windowsCliEnv()` gives the CLI process those variables back, because Node and the CLI need `SystemRoot` and `USERPROFILE` on Windows. Raycast's own Node is ARM64 here, from its package in `C:\Program Files\WindowsApps`.
- **Passed in Raycast:** Add Org (browser sign-in, org listed), Set as Default (Ctrl+Shift+D), Org Details with installed packages, Logout (org removed; the CLI also clears `target-org`), and the "Salesforce CLI Not Installed" toast.
- **`ray develop` is unreliable on Windows:** the first build works, then it fails with esbuild's "The service was stopped" on a rebuild, and sometimes on start. It also needs `-I` when run without a terminal. Workaround: stop it and run `npx ray build -I -e dev -o "%USERPROFILE%\.config\raycast\extensions\quickforce-salesforce-toolkit"`; Raycast reads the new build the next time a command opens.
- **Not tried on Windows yet:** the widgets, the menu bar command, the AI tools and the other commands (they don't use the CLI).
- **Test setup:** `prlctl exec "Windows 11" --current-user …` runs commands in the Parallels VM; the Mac home folder is `Z:` there. A copy of the extension with `"Windows"` added to `platforms` lives at `C:\Users\kelant\Dev\quickforce`.
