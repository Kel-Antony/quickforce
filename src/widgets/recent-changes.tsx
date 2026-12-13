import {
  Action,
  ActionPanel,
  Color,
  getPreferenceValues,
  Icon,
  launchCommand,
  LaunchType,
  showToast,
  Toast,
  Widget,
} from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { openOrg, openOrgToPage } from "../lib/sfdx";
import { describeWidgetError, resolveWidgetOrg } from "../lib/widget-org";
import {
  changeDate,
  DEPLOYMENT_STATUS_PATH,
  describeActor,
  describeDeployment,
  Deployment,
  formatRelativeTime,
  getRecentChanges,
  RecentChange,
  SETUP_AUDIT_TRAIL_PATH,
  summarizeChange,
} from "../lib/recent-changes";

const MAX_ROWS = 8;
const TITLE_MAX = 80;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

async function run(task: () => Promise<void>, failureTitle: string) {
  try {
    await task();
  } catch (error) {
    await showToast({
      style: Toast.Style.Failure,
      title: failureTitle,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function openPage(target: string, path: string, failureTitle: string) {
  return () => run(() => openOrgToPage(target, "custom", path), failureTitle);
}

function openManageOrgs() {
  return run(() => launchCommand({ name: "list-orgs", type: LaunchType.UserInitiated }), "Couldn't open Manage Orgs");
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

function ChangeRow({ change, target }: { change: RecentChange; target: string }) {
  const who = describeActor(change);
  const when = changeDate(change);
  const accessories = [{ text: formatRelativeTime(when), tooltip: new Date(when).toLocaleString() }];

  if (change.kind === "setup") {
    return (
      <Widget.List.Item
        id={change.id}
        icon={{ value: { source: Icon.Gear, tintColor: Color.Blue }, tooltip: change.section || "Setup change" }}
        title={truncate(change.display, TITLE_MAX)}
        subtitle={who}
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
      icon={{ value: { source: Icon.Upload, tintColor: deployColor(change) }, tooltip: change.status }}
      title={describeDeployment(change)}
      subtitle={who}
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
      const { target, label } = await resolveWidgetOrg(pref);
      const changes = await getRecentChanges(target, { maxItems: MAX_ROWS });
      return { target, label, ...changes };
    },
    [preferredOrg],
    { onError: () => undefined },
  );

  if (error && !isLoading) {
    const { title, subtitle } = describeWidgetError(error, preferredOrg);
    return (
      <Widget.List
        isLoading={false}
        layout="rows"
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
    return <Widget.List isLoading={isLoading} layout="rows" />;
  }

  const { target, items, setupUnavailable } = data;

  return (
    <Widget.List
      isLoading={isLoading}
      layout="rows"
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
          <Action title="Open Org" icon={Icon.Globe} onAction={() => run(() => openOrg(target), "Couldn't open org")} />
        </ActionPanel>
      }
    >
      {items.map((change) => (
        <ChangeRow key={`${change.kind}-${change.id}`} change={change} target={target} />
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
