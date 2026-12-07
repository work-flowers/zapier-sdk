// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/gcal-client-meeting-to-harvest-time
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

const HARVEST_CONNECTION = "harvest_wf";
const HARVEST_API = "https://api.harvestapp.com/v2";

// Zapier Table of company ids, mirrored from Notion Companies by
// notion-companies-to-zapier-table. A row with a Harvest Client ID is a client;
// its Domain (a link field, "https://knoxxfoods.com" or "knoxxfoods.com") is how
// an attendee's email is matched to it.
const COMPANY_TABLE = "01JM8PH8YM93A482M8BFZ6WKW6";
const HARVEST_CLIENT_FIELD = "Harvest Client ID";
const DOMAIN_FIELD = "Domain";

// The task a client meeting is logged against, matching how calendar imports
// were filed by hand in the Harvest UI.
const MEETING_TASK_NAME = "Advisory";

// Harvest tasks are account-wide and only *assigned* to projects, so Advisory
// has one id on every project (verified on all three active projects,
// 2026-12-07). Used without a lookup; if Harvest refuses an entry, the task is
// re-read by name before retrying, so a changed id heals itself.
const ADVISORY_TASK_ID = 25349639;

// Harvest Projects (New) Table: one row per Harvest project with project_id,
// client_id, is_active, Name (and Project Page ID for the timer Zaps). Read only
// here; written by harvest-new-project-to-zapier-table,
// harvest-project-status-to-zapier-table and notion-project-to-harvest-client-project.
const PROJECT_TABLE = "01K8A2KV9X1W95GAB6Y69D7G4C";

// Our own domain: attendees here are never the client.
const OWN_DOMAINS = new Set(["work.flowers"]);

// --- Pure helpers ----------------------------------------------------------
function normalizeInput(rawInput: unknown): unknown {
  // The trigger pipeline can deliver input double-encoded (a JSON string of a
  // JSON string). Parse until we reach a non-string, or stop on parse failure.
  let v: unknown = rawInput;
  for (let i = 0; i < 4 && typeof v === "string"; i++) {
    const t = v.trim();
    if (t[0] !== "{" && t[0] !== "[" && t[0] !== '"') break;
    try {
      v = JSON.parse(t);
    } catch {
      break;
    }
  }
  return v;
}

function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

type Attendee = { email: string; self: boolean; declined: boolean; resource: boolean };

type CalendarEvent = {
  id: string;
  seriesId: string;
  summary: string;
  status: string;
  eventType: string;
  startDateTime: string | null; // null for an all-day event
  durationMinutes: number | null;
  htmlLink: string | null;
  attendees: Attendee[];
};

/** The Google Calendar "Event Ended" record. Zapier adds `duration_minutes`
 *  to the plain API event, which saves doing date arithmetic in the body. */
function extractEvent(raw: unknown): CalendarEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, any>;
  const id = firstString(o.id);
  if (!id || o.kind !== "calendar#event") return null;
  const minutes = Number(o.duration_minutes);
  const attendees: Attendee[] = Array.isArray(o.attendees)
    ? o.attendees
        .filter((a: any) => typeof a?.email === "string")
        .map((a: any) => ({
          email: a.email.trim().toLowerCase(),
          self: a.self === true,
          declined: a.responseStatus === "declined",
          resource: a.resource === true,
        }))
    : [];
  return {
    id,
    seriesId: firstString(o.recurringEventId) ?? id,
    summary: firstString(o.summary) ?? "",
    status: firstString(o.status) ?? "",
    eventType: firstString(o.eventType) ?? "default",
    startDateTime: firstString(o.start?.dateTime),
    durationMinutes: Number.isFinite(minutes) ? minutes : null,
    htmlLink: firstString(o.htmlLink),
    attendees,
  };
}

/** Why an event is not a loggable meeting, or null when it is. */
function skipReason(e: CalendarEvent): string | null {
  if (e.status === "cancelled") return "cancelled";
  if (e.eventType !== "default") return `event-type-${e.eventType}`;
  if (!e.startDateTime) return "all-day";
  if (!e.durationMinutes || e.durationMinutes <= 0) return "no-duration";
  if (e.attendees.some((a) => a.self && a.declined)) return "declined";
  return null;
}

/** "https://www.knoxxfoods.com/about" -> "knoxxfoods.com". */
function hostOf(value: string): string | null {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split(/[/?#]/)[0]
    .replace(/^www\./, "")
    .replace(/\.$/, "");
  return host.includes(".") ? host : null;
}

/** Domains of the guests who were not us and did not decline. */
function guestDomains(e: CalendarEvent): string[] {
  const domains = new Set<string>();
  for (const a of e.attendees) {
    if (a.self || a.declined || a.resource) continue;
    const domain = a.email.split("@")[1];
    if (domain && !OWN_DOMAINS.has(domain)) domains.add(domain);
  }
  return [...domains];
}

/** True when `domain` is the client's domain or a subdomain of it. */
function domainMatches(domain: string, clientDomain: string): boolean {
  return domain === clientDomain || domain.endsWith(`.${clientDomain}`);
}

function linkText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    return firstString(v.link, v.text) ?? "";
  }
  return "";
}

type Client = { clientId: string; name: string; domain: string };

/** Where a meeting is filed, and whether that came from the Table or Harvest. */
type Target = { projectId: number; projectName: string; taskId: number; source: "table" | "live" };

/** A row of the Harvest Projects (New) Table that names a real, active project:
 *  older rows can carry a Notion project code ("WF-20") instead of a Harvest id. */
function cachedProjects(rows: any[], clientId: string): { projectId: number; name: string }[] {
  const out: { projectId: number; name: string }[] = [];
  for (const r of rows) {
    const d = r?.data ?? {};
    const projectId = firstString(d.project_id);
    if (firstString(d.client_id) !== clientId || d.is_active !== true) continue;
    if (!projectId || !/^\d+$/.test(projectId)) continue;
    out.push({ projectId: Number(projectId), name: firstString(d.Name) ?? `project ${projectId}` });
  }
  return out;
}

/** Find an entry this meeting already has among the project's entries for its
 *  day: one this Zap made (external reference = event id), or one Harvest's own
 *  calendar import made (notes = event title, no reference). */
function findLogged(entries: any[], eventId: string, title: string): { entryId: number; how: string } | null {
  const byRef = entries.find((t) => t?.external_reference?.id === eventId);
  if (typeof byRef?.id === "number") return { entryId: byRef.id, how: "external-reference" };
  const wanted = title.trim().toLowerCase();
  const byTitle = entries.find(
    (t) => typeof t?.notes === "string" && t.notes.trim().toLowerCase() === wanted,
  );
  return typeof byTitle?.id === "number" ? { entryId: byTitle.id, how: "same-title-same-day" } : null;
}

async function harvestGet(path: string): Promise<any> {
  const res = await sdk.fetch(`${HARVEST_API}${path}`, { connection: HARVEST_CONNECTION });
  if (!res.ok) throw new Error(`[Harvest] GET ${path} -> ${res.status}: ${await res.text()}`);
  return res.json();
}

type Logged =
  | { outcome: "existing"; entryId: number; how: string }
  | { outcome: "created"; entryId: number }
  | { outcome: "rejected"; rejected: string };

type Meeting = { id: string; seriesId: string; summary: string; htmlLink: string | null; spentDate: string; hours: number };

/** One step: read the project's entries for the meeting's day, then POST only
 *  if the meeting is not among them. A step retry re-reads first, so an
 *  ambiguous failure cannot log it twice. Takes `ctx` so the step id can vary
 *  between the first attempt and the retry on a refreshed target. */
async function logOnce(ctx: any, stepId: string, target: Target, m: Meeting): Promise<Logged> {
  return ctx.step(stepId, async (): Promise<Logged> => {
    const day = await harvestGet(
      `/time_entries?project_id=${target.projectId}&from=${m.spentDate}&to=${m.spentDate}&per_page=2000`,
    );
    const hit = findLogged(day?.time_entries ?? [], m.id, m.summary);
    if (hit) return { outcome: "existing", ...hit };
    const res = await sdk.fetch(`${HARVEST_API}/time_entries`, {
      method: "POST",
      connection: HARVEST_CONNECTION,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: target.projectId,
        task_id: target.taskId,
        spent_date: m.spentDate,
        hours: m.hours,
        notes: m.summary,
        external_reference: {
          id: m.id,
          group_id: m.seriesId,
          ...(m.htmlLink ? { permalink: m.htmlLink } : {}),
        },
      }),
    });
    // A 4xx is Harvest refusing the entry (archived project, task not on the
    // project): nothing was written. Return it rather than throw, so the step
    // does not retry and exhaust, which would hide Harvest's message.
    if (res.status >= 400 && res.status < 500) {
      return { outcome: "rejected", rejected: `${res.status}: ${await res.text()}` };
    }
    if (!res.ok) throw new Error(`[Harvest] create time entry -> ${res.status}: ${await res.text()}`);
    const body: any = await res.json();
    if (typeof body?.id !== "number") throw new Error(`[Harvest] create returned no id: ${JSON.stringify(body).slice(0, 300)}`);
    return { outcome: "created", entryId: body.id };
  });
}

// --- Workflow --------------------------------------------------------------
const workflow = defineDurable("gcal-client-meeting-to-harvest-time", async (ctx, rawInput) => {
  const event = extractEvent(normalizeInput(rawInput));
  if (!event) {
    // A polling trigger never sends an empty ping, so anything unreadable is a
    // real event whose shape we failed to understand.
    throw new Error(
      `Unrecognized Google Calendar event payload: ${JSON.stringify(rawInput).slice(0, 500)}`,
    );
  }

  const reason = skipReason(event);
  if (reason) {
    console.log(`Skipping ${event.id} (${event.summary}): ${reason}`);
    return { skipped: reason, eventId: event.id };
  }

  const domains = guestDomains(event);
  if (domains.length === 0) {
    console.log(`Skipping ${event.id} (${event.summary}): no external guests`);
    return { skipped: "no-external-guests", eventId: event.id };
  }

  // Table reads cost no tasks. Only rows with a Harvest Client ID are clients.
  const clients = await ctx.step("load-harvest-clients", async () => {
    const out: Client[] = [];
    let cursor: string | undefined = undefined;
    for (let page = 0; page < 10; page++) {
      const res: any = await sdk.listTableRecords({
        table: COMPANY_TABLE,
        keyMode: "names",
        filters: [{ fieldKey: HARVEST_CLIENT_FIELD, operator: "isnull", value: false }],
        pageSize: 1000,
        ...(cursor ? { cursor } : {}),
      });
      for (const r of res.data ?? []) {
        const clientId = firstString(r.data?.[HARVEST_CLIENT_FIELD]);
        const domain = hostOf(linkText(r.data?.[DOMAIN_FIELD]));
        if (clientId && /^\d+$/.test(clientId) && domain) {
          out.push({ clientId, name: firstString(r.data?.["Company Name"]) ?? "", domain });
        }
      }
      cursor = res.nextCursor ?? undefined;
      if (!cursor) return out;
    }
    throw new Error(`[Table] Company IDs did not finish paginating (${out.length} clients read)`);
  });

  const matched = new Map<string, Client>();
  for (const d of domains) {
    for (const c of clients) if (domainMatches(d, c.domain)) matched.set(c.clientId, c);
  }
  if (matched.size === 0) {
    console.log(`Skipping ${event.id} (${event.summary}): no client among ${domains.join(", ")}`);
    return { skipped: "no-client-guests", eventId: event.id, domains };
  }
  if (matched.size > 1) {
    const names = [...matched.values()].map((c) => c.name).join(", ");
    throw new Error(
      `"${event.summary}" (${event.id}) has guests from several Harvest clients (${names}); ` +
        `log it by hand.`,
    );
  }
  const client = [...matched.values()][0];

  // Which project to file on. The Harvest Projects (New) Table (free) already
  // tracks every Harvest project's client and is_active, kept current by
  // harvest-new-project-to-zapier-table and harvest-project-status-to-zapier-table.
  // Exactly one active row for the client is a cache hit; anything else asks
  // Harvest. A stale row costs nothing extra until Harvest refuses the entry,
  // and that refusal is what triggers the live re-check below.
  const cached = await ctx.step("load-cached-project", async () => {
    const res: any = await sdk.listTableRecords({
      table: PROJECT_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "client_id", operator: "exact", value: client.clientId }],
      pageSize: 100,
    });
    return cachedProjects(res?.data ?? [], client.clientId);
  });

  let target: Target;
  if (cached.length === 1) {
    target = {
      projectId: cached[0].projectId,
      projectName: cached[0].name,
      taskId: ADVISORY_TASK_ID,
      source: "table",
    };
  } else {
    const live = await ctx.step("resolve-project-live", async () => {
      const body = await harvestGet(`/projects?client_id=${client.clientId}&is_active=true`);
      return (body?.projects ?? []).map((p: any) => ({ id: p.id as number, name: String(p.name) }));
    });
    if (live.length === 0) {
      // A former client: meeting them is not billable work on any project.
      console.log(`Skipping ${event.id} (${event.summary}): ${client.name} has no active project`);
      return { skipped: "client-has-no-active-project", eventId: event.id, client: client.name };
    }
    if (live.length > 1) {
      throw new Error(
        `${client.name} has ${live.length} active Harvest projects, so "${event.summary}" ` +
          `(${event.id}) cannot be filed automatically; log it by hand.`,
      );
    }
    target = { projectId: live[0].id, projectName: live[0].name, taskId: ADVISORY_TASK_ID, source: "live" };
  }

  const meeting: Meeting = {
    id: event.id,
    seriesId: event.seriesId,
    summary: event.summary,
    htmlLink: event.htmlLink,
    spentDate: event.startDateTime!.slice(0, 10), // calendar-local date
    hours: Math.round((event.durationMinutes! / 60) * 100) / 100,
  };

  let logged = await logOnce(ctx, "log-time-entry", target, meeting);

  if (logged.outcome === "rejected") {
    // Harvest refused, so nothing was written. Re-read the truth (active
    // projects, and the Advisory task by name) and retry once if it differs
    // from what we tried; otherwise surface Harvest's own message.
    const firstRefusal = logged.rejected;
    const fresh = await ctx.step("diagnose-refusal", async () => {
      const body = await harvestGet(`/projects?client_id=${client.clientId}&is_active=true`);
      const projects: any[] = body?.projects ?? [];
      if (projects.length !== 1) {
        return { projectCount: projects.length, projectId: null, projectName: null, taskId: null };
      }
      const tasks = await harvestGet(`/projects/${projects[0].id}/task_assignments?is_active=true`);
      const task = (tasks?.task_assignments ?? []).find((t: any) => t?.task?.name === MEETING_TASK_NAME);
      return {
        projectCount: 1,
        projectId: projects[0].id as number,
        projectName: String(projects[0].name),
        taskId: typeof task?.task?.id === "number" ? (task.task.id as number) : null,
      };
    });
    if (fresh.projectCount === 0) {
      console.log(`Skipping ${event.id} (${event.summary}): ${client.name} has no active project`);
      return { skipped: "client-has-no-active-project", eventId: event.id, client: client.name };
    }
    if (fresh.projectId === null || fresh.projectName === null) {
      throw new Error(
        `${client.name} has ${fresh.projectCount} active Harvest projects, so "${event.summary}" ` +
          `(${event.id}) cannot be filed automatically; log it by hand.`,
      );
    }
    if (fresh.taskId === null) {
      throw new Error(
        `Harvest project "${fresh.projectName}" has no active "${MEETING_TASK_NAME}" task; ` +
          `add it to the project, then replay this run.`,
      );
    }
    if (fresh.projectId === target.projectId && fresh.taskId === target.taskId) {
      throw new Error(`[Harvest] refused the time entry for "${event.summary}": ${firstRefusal}`);
    }
    console.log(
      `Harvest refused project ${target.projectId}/task ${target.taskId} (${target.source}); ` +
        `retrying on ${fresh.projectId}/${fresh.taskId}`,
    );
    target = { projectId: fresh.projectId, projectName: fresh.projectName, taskId: fresh.taskId, source: "live" };
    logged = await logOnce(ctx, "log-time-entry-refreshed", target, meeting);
    if (logged.outcome === "rejected") {
      throw new Error(`[Harvest] refused the time entry for "${event.summary}": ${logged.rejected}`);
    }
  }

  if (logged.outcome === "existing") {
    console.log(`Skipping ${event.id} (${event.summary}): already logged (${logged.how})`);
    return { skipped: "already-logged", eventId: event.id, entryId: logged.entryId, how: logged.how };
  }

  return {
    logged: true,
    eventId: event.id,
    client: client.name,
    project: target.projectName,
    projectSource: target.source,
    spentDate: meeting.spentDate,
    hours: meeting.hours,
    entryId: logged.entryId,
  };
});

export default workflow;
