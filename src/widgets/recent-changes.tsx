import { Action, ActionPanel, Color, getPreferenceValues, Icon, Widget } from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { openOrg, openOrgToPage } from "../lib/sfdx";
import { describeWidgetError, openManageOrgs, resolveWidgetOrg, runWidgetAction } from "../lib/widget-org";
import { formatRelativeTime } from "../lib/utils";
import {
  changeDate,
  DEPLOYMENT_STATUS_PATH,
  describeActor,
  describeDeployment,
  Deployment,
  getRecentChanges,
  compactDisplay,
  isOwnChange,
  RecentChange,
  SETUP_AUDIT_TRAIL_PATH,
  summarizeChange,
} from "../lib/recent-changes";

const MAX_ROWS = 8;
const TITLE_MAX = 80;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function openPage(target: string, path: string, failureTitle: string) {
  return () => runWidgetAction(failureTitle, () => openOrgToPage(target, "custom", path));
}

function deployColor(d: Deployment): Color {
  switch (d.status) {
    case "Succeeded":
      return Color.Green;
    case "Failed":
      return Color.Red;
    case "Canceled":
      return Color.SecondaryText;
    default:
      // InProgress, Pending, Canceling, SucceededPartial
      return Color.Orange;
  }
}

function firstName(name: string): string {
  return name.split(" ")[0] || name;
}

function ChangeRow({ change, target, username }: { change: RecentChange; target: string; username: string }) {
  const who = describeActor(change);
  // Rows are narrow (two or three columns), so only name the author when it isn't the
  // logged-in user: changes by teammates or an agent's integration user are the ones to notice.
  const subtitle = who && !isOwnChange(change, username) ? firstName(who) : undefined;
  const when = changeDate(change);
  const accessories = [{ text: formatRelativeTime(when, Date.now(), ""), tooltip: new Date(when).toLocaleString() }];
  const detail = [change.kind === "setup" ? change.display : describeDeployment(change), who && `by ${who}`]
    .filter(Boolean)
    .join(" · ");

  if (change.kind === "setup") {
    return (
      <Widget.List.Item
        id={change.id}
        icon={{ value: { source: Icon.Gear, tintColor: Color.Blue }, tooltip: detail }}
        title={truncate(compactDisplay(change.display), TITLE_MAX)}
        subtitle={subtitle}
        accessories={accessories}
        actions={
          <ActionPanel>
            <Action
              title="Open Setup Audit Trail"
              icon={Icon.List}
              onAction={openPage(target, SETUP_AUDIT_TRAIL_PATH, "Couldn't open Setup Audit Trail")}
            />
            <Action.CopyToClipboard title="Copy Summary" content={summarizeChange(change)} />
          </ActionPanel>
        }
      />
    );
  }

  return (
    <Widget.List.Item
      id={change.id}
      icon={{ value: { source: Icon.Upload, tintColor: deployColor(change) }, tooltip: detail }}
      title={describeDeployment(change)}
      subtitle={subtitle}
      accessories={accessories}
      actions={
        <ActionPanel>
          <Action
            title="Open Deployment Status"
            icon={Icon.Upload}
            onAction={openPage(target, DEPLOYMENT_STATUS_PATH, "Couldn't open Deployment Status")}
          />
          <Action.CopyToClipboard title="Copy Summary" content={summarizeChange(change)} />
        </ActionPanel>
      }
    />
  );
}

export default function RecentChangesWidget() {
  const { org: preferredOrg } = getPreferenceValues<Preferences.Widgets.RecentChanges>();

  const { data, error, isLoading } = useCachedPromise(
    async (pref?: string) => {
      const { org, target, label } = await resolveWidgetOrg(pref);
      const changes = await getRecentChanges(target, { maxItems: MAX_ROWS });
      return { target, label, username: org.username, ...changes };
    },
    [preferredOrg],
    { onError: () => undefined },
  );

  if (error && !isLoading) {
    const { title, subtitle } = describeWidgetError(error, preferredOrg);
    return (
      <Widget.List
        isLoading={false}
        layout="tiles"
        actions={
          <ActionPanel>
            <Action title="Manage Salesforce Orgs" icon={Icon.Cloud} onAction={openManageOrgs} />
          </ActionPanel>
        }
      >
        <Widget.EmptyState title={title} subtitle={subtitle} />
      </Widget.List>
    );
  }

  if (!data) {
    return <Widget.List isLoading={isLoading} layout="tiles" />;
  }

  const { target, items, setupUnavailable } = data;

  return (
    <Widget.List
      isLoading={isLoading}
      layout="tiles"
      actions={
        <ActionPanel>
          <Action
            title="Open Setup Audit Trail"
            icon={Icon.List}
            onAction={openPage(target, SETUP_AUDIT_TRAIL_PATH, "Couldn't open Setup Audit Trail")}
          />
          <Action
            title="Open Deployment Status"
            icon={Icon.Upload}
            onAction={openPage(target, DEPLOYMENT_STATUS_PATH, "Couldn't open Deployment Status")}
          />
          <Action
            title="Open Org"
            icon={Icon.Globe}
            onAction={() => runWidgetAction("Couldn't open org", () => openOrg(target))}
          />
        </ActionPanel>
      }
    >
      {items.map((change) => (
        <ChangeRow key={`${change.kind}-${change.id}`} change={change} target={target} username={data.username} />
      ))}
      {setupUnavailable === "no-permission" ? (
        <Widget.EmptyState
          title="Can't read Setup Audit Trail"
          subtitle={`Needs "View Setup and Configuration" in ${data.label}`}
        />
      ) : (
        <Widget.EmptyState title="No recent changes" subtitle={`Nothing in ${data.label}'s Setup Audit Trail`} />
      )}
    </Widget.List>
  );
}
