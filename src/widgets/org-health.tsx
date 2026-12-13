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
import { ApexJobsAccessError, FailedApexJob, getOrgHealth } from "../lib/org-health";
import { openOrg, openOrgToPage } from "../lib/sfdx";
import { TrustAlert, trustInstanceUrl } from "../lib/trust";
import { describeWidgetError, resolveWidgetOrg } from "../lib/widget-org";

const APEX_JOBS_PATH = "/lightning/setup/AsyncApexJobs/home";
const MAX_JOB_ROWS = 8;
const MAX_ALERT_ROWS = 2;

async function loadOrgHealth(preferredOrg?: string) {
  const { org, target, label } = await resolveWidgetOrg(preferredOrg);
  const health = await getOrgHealth(target, org.username, { hours: 24, limit: 20 });
  return { target, label, ...health };
}

async function runSafely(title: string, action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    await showToast({
      style: Toast.Style.Failure,
      title,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function relativeTime(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function shortDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function jobErrorText(job: FailedApexJob): string {
  if (job.extendedStatus) return job.extendedStatus.replace(/\s+/g, " ").trim();
  if (job.numberOfErrors > 0) {
    return job.totalJobItems > 0
      ? `${job.numberOfErrors} of ${job.totalJobItems} batches failed`
      : `${job.numberOfErrors} error${job.numberOfErrors === 1 ? "" : "s"}`;
  }
  return job.status;
}

function excerpt(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function alertRow(alert: TrustAlert) {
  if (alert.kind === "incident") {
    const color = alert.severity === "major" ? Color.Red : Color.Orange;
    const services = alert.serviceKeys.slice(0, 2).join(", ");
    return {
      id: `trust-incident-${alert.id}`,
      title: `Incident on ${alert.instanceKey}`,
      subtitle: { value: [alert.type, services].filter(Boolean).join(" · "), color },
      icon: { source: Icon.ExclamationMark, tintColor: color },
      accessories: alert.startTime ? [{ text: { value: relativeTime(alert.startTime), color } }] : [],
    };
  }
  const color = Color.Orange;
  const when = alert.inProgress
    ? `until ${shortDateTime(alert.plannedEndTime)}`
    : shortDateTime(alert.plannedStartTime);
  return {
    id: `trust-maintenance-${alert.id}`,
    title: `Maintenance on ${alert.instanceKey} · ${when}`,
    subtitle: { value: alert.inProgress ? `In progress · ${alert.name}` : alert.name, color },
    icon: { source: Icon.Hammer, tintColor: color },
    accessories: [],
  };
}

export default function OrgHealthWidget() {
  const { org: preferredOrg } = getPreferenceValues<Preferences.Widgets.OrgHealth>();
  const { data, error, isLoading } = useCachedPromise(loadOrgHealth, [preferredOrg], {
    // Widgets render failures as an EmptyState, not a toast.
    onError: () => undefined,
  });

  if (error) {
    const { title, subtitle } =
      error instanceof ApexJobsAccessError
        ? { title: "No access to Apex jobs", subtitle: error.message }
        : describeWidgetError(error, preferredOrg);
    return (
      <Widget.List
        layout="rows"
        isLoading={isLoading}
        actions={
          <ActionPanel>
            <Action
              title="Manage Salesforce Orgs"
              icon={Icon.List}
              onAction={() => launchCommand({ name: "list-orgs", type: LaunchType.UserInitiated })}
            />
          </ActionPanel>
        }
      >
        <Widget.EmptyState title={title} subtitle={subtitle} />
      </Widget.List>
    );
  }

  if (!data) {
    return (
      <Widget.List layout="rows" isLoading={isLoading}>
        <Widget.EmptyState title="Org Health" subtitle="Loading…" />
      </Widget.List>
    );
  }

  const { target, label } = data;
  const openApexJobs = () =>
    runSafely("Couldn't open Apex Jobs", () => openOrgToPage(target, "custom", APEX_JOBS_PATH));
  const openWholeOrg = () => runSafely("Couldn't open org", () => openOrg(target));

  const alerts = data.trustAlerts.slice(0, MAX_ALERT_ROWS);
  const jobs = data.failedJobs.slice(0, MAX_JOB_ROWS);

  return (
    <Widget.List
      layout="rows"
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action title="Open Apex Jobs" icon={Icon.List} onAction={openApexJobs} />
          <Action title="Open Org" icon={Icon.Globe} onAction={openWholeOrg} />
        </ActionPanel>
      }
    >
      {alerts.map((alert) => {
        const row = alertRow(alert);
        return (
          <Widget.List.Item
            key={row.id}
            id={row.id}
            title={row.title}
            subtitle={row.subtitle}
            icon={row.icon}
            accessories={row.accessories}
            actions={
              <ActionPanel>
                <Action.OpenInBrowser title="Open Trust Status" url={trustInstanceUrl(alert.instanceKey)} />
              </ActionPanel>
            }
          />
        );
      })}
      {jobs.length === 0 ? (
        <Widget.List.Item
          id="no-failed-jobs"
          title="No failed jobs in 24h"
          subtitle={label}
          icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
          actions={
            <ActionPanel>
              <Action title="Open Apex Jobs" icon={Icon.List} onAction={openApexJobs} />
            </ActionPanel>
          }
        />
      ) : (
        jobs.map((job) => {
          const errorText = jobErrorText(job);
          return (
            <Widget.List.Item
              key={job.id}
              id={`job-${job.id}`}
              title={job.className || job.jobType}
              subtitle={`${job.jobType} · ${excerpt(errorText)}`}
              icon={{ source: Icon.XMarkCircle, tintColor: Color.Red }}
              accessories={[{ text: relativeTime(job.completedDate), tooltip: shortDateTime(job.completedDate) }]}
              actions={
                <ActionPanel>
                  <Action title="Open Apex Jobs" icon={Icon.List} onAction={openApexJobs} />
                  <Action.CopyToClipboard title="Copy Error" content={errorText} />
                </ActionPanel>
              }
            />
          );
        })
      )}
    </Widget.List>
  );
}
