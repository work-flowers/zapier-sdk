// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/gws-suspended-user-offboarding
//
// Durable port of the classic Zap "Deactivate User Accounts", the offboarding
// counterpart of gws-new-user-provisioning. When a Google Workspace user is
// suspended:
//   1. Look up their ACTIVE row in the "Internal User IDs" Zapier Table (free).
//      No active row = not tracked or already offboarded: skip for free.
//   2. Deactivate them in Harvest (PATCH /v2/users/{id} is_active=false) and
//      remove them from the work-flowers GitHub org, the two systems whose API
//      allows it on our plans.
//   3. Create ONE Notion task for Dennis with a to-do per account: Harvest,
//      GitHub and Google ticked when done; Slack / Notion / Zapier / Lovable / Supercut /
//      Cal.com (when the row has an id) plus a fixed list (1Password, Claude,
//      Bullet.so, BetterContact, Scheduled.so) left to do by hand, since none
//      of them can remove a member by API on our plans.
//   4. Mark the Table row inactive with a timestamp, then DM Dennis on Slack.
// Linear was dropped: work.flowers no longer uses it.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
/** Zapier Table "Internal User IDs". keyMode "ids": f2 Email, f3 Slack User ID,
 *  f4 Harvest User ID, f6 Notion User ID, f7 Zapier ID, f10 Active,
 *  f11 deactivation timestamp, f13/f14 First/Last Name, f16 Lovable User ID,
 *  f17 Supercut User ID, f18 Cal.com User ID, f20 GitHub Username.
 *  f16-f18 are filled by the table-only polls in
 *  internal-user-ids-to-table-and-notion; f20 is entered by hand at onboarding
 *  and policed by github-org-access-check. */
const USER_ID_TABLE = "01JM3J9SG5X6S8GBSSC8AS28AT";

const NOTION_CONNECTION = "notion_wf";
/** Notion Tasks data source (has a default template). */
const TASKS_DS = "27a91b07-11ac-81ed-973f-000ba6da1441";
/** Dennis in the work.flowers Notion workspace (Tasks Assignee, limit 1). */
const DENNIS_NOTION_USER = "121d872b-594c-810b-ba5a-000206eeef1e";

const HARVEST_CONNECTION = "harvest_wf";
const HARVEST_API = "https://api.harvestapp.com/v2";

const GITHUB_CONNECTION = "github_api";
const GITHUB_ORG = "work-flowers";
const GITHUB_ORG_API = `https://api.github.com/orgs/${GITHUB_ORG}`;

const SLACK_CONNECTION = "slack_wf";
/** Dennis's Slack user id (a DM, not a channel). */
const SLACK_DM_TARGET = "U07SZ8SA760";

const TIME_ZONE = "Asia/Singapore";

// --- Pure helpers ------------------------------------------------------------

/** The trigger pipeline can deliver input double-encoded; run-durable delivers
 *  it single-encoded. Parse until we reach a non-string. */
export function normalizeInput(rawInput: unknown): unknown {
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

/** True when the payload carries no value anywhere (a UI test or empty tick). */
export function isEmptyPing(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s === "") return true;
    if (s[0] !== "{" && s[0] !== "[") return false;
    try {
      return isEmptyPing(JSON.parse(s));
    } catch {
      return false;
    }
  }
  if (Array.isArray(raw)) return raw.every(isEmptyPing);
  if (typeof raw === "object") return Object.values(raw as Record<string, unknown>).every(isEmptyPing);
  return false;
}

function str(v: unknown): string | null {
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

/** Lowercased, validated email: the Table's Email column is all-lowercase. */
export function cleanEmail(v: unknown): string | null {
  const s = str(v)?.toLowerCase() ?? null;
  return s && EMAIL_RE.test(s) ? s : null;
}

/** The trigger declares `suspended` as a string; the API sends a boolean.
 *  Accept both, and nothing else counts as suspended. */
export function isSuspended(v: unknown): boolean {
  return v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");
}

/** Zapier Tables booleans come back as true/false; be lenient with strings. */
function isTrue(v: unknown): boolean {
  return v === true || v === "true" || v === 1;
}

function firstResult(res: any): any {
  if (res && Array.isArray(res.data)) return res.data[0] ?? null;
  if (Array.isArray(res)) return res[0] ?? null;
  return res ?? null;
}

export type HarvestOutcome =
  | { status: "deactivated" }
  | { status: "not-found" }
  | { status: "refused"; detail: string };

export type GithubOutcome =
  | { status: "removed" }
  | { status: "not-found" }
  | { status: "refused"; detail: string };

/** What a GitHub removal response means. 404 = not on that list, 4xx = refused
 *  and nothing changed; anything else is worth a retry. */
export function classifyGithubDelete(status: number): "removed" | "not-found" | "refused" | "retry" {
  if (status === 204) return "removed";
  if (status === 404) return "not-found";
  if (status >= 400 && status < 500 && status !== 429) return "refused";
  return "retry";
}

/** GitHub usernames: letters, digits and hyphens, at most 39. Accepts a pasted
 *  "@name" or profile URL. Null when the cell holds something else, so a typo
 *  never reaches a DELETE. */
export function cleanGithubUsername(v: unknown): string | null {
  const s = str(v)
    ?.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/^@/, "")
    .replace(/\/$/, "");
  return s && /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(s) ? s : null;
}

export type Offboarding = {
  email: string;
  name: string;
  slackId: string | null;
  notionId: string | null;
  zapierId: string | null;
  harvestId: string | null;
  lovableId: string | null;
  supercutId: string | null;
  calcomId: string | null;
  /** Raw cell value, so an unusable one still shows on the checklist. */
  githubUsername: string | null;
  harvest: HarvestOutcome | null;
  github: GithubOutcome | null;
};

/** Accounts checked on every offboarding, whatever the Table holds: either
 *  every team member gets them (1Password, Claude) or Dennis listed them
 *  (2026-12-21) and nothing records who has them. None can remove a member by
 *  API on our plans, so each is a checkbox. Add or drop a tool here; the order
 *  is the checklist's order. */
const ALWAYS_CHECK: { name: string; how: string }[] = [
  { name: "1Password", how: "suspend, then remove once their vault items are handed over (Admin console > People)" },
  { name: "Claude", how: "remove from the team (Organization settings > Members > Remove from team)" },
  { name: "Bullet.so", how: "remove their access" },
  { name: "BetterContact", how: "remove their access" },
  { name: "Scheduled.so", how: "remove their access" },
];

/** Apps whose membership the Table records (free polls fill the ids), so each
 *  is listed only when the person's row has an id. */
const ID_CHECK: { name: string; id: (o: Offboarding) => string | null; how: string }[] = [
  { name: "Lovable", id: (o) => o.lovableId, how: "remove from the workspace (Workspace settings > People)" },
  { name: "Supercut", id: (o) => o.supercutId, how: "remove from the workspace" },
  { name: "Cal.com", id: (o) => o.calcomId, how: "remove from the workFlowers team" },
];

/** Accounts still to remove by hand. */
export function manualAccounts(o: Offboarding): string[] {
  const out: string[] = [];
  if (o.slackId) out.push("Slack");
  if (o.notionId) out.push("Notion");
  if (o.zapierId) out.push("Zapier");
  if (o.harvestId && o.harvest?.status !== "deactivated") out.push("Harvest");
  if (o.githubUsername && o.github?.status !== "removed") out.push("GitHub");
  out.push(...ID_CHECK.filter((a) => a.id(o)).map((a) => a.name));
  out.push(...ALWAYS_CHECK.map((a) => a.name));
  return out;
}

/** The task body: one to-do per account, ticked where the Zap already did it. */
export function taskBody(o: Offboarding): string {
  const lines: string[] = [
    `Automated offboarding for **${o.name}** (${o.email}). Tick each account off once it is done; the task is Done when the list is.`,
    "",
    "- [x] Google Workspace: suspended (this is what started the offboarding)",
  ];
  if (o.harvestId) {
    const h = o.harvest;
    if (h?.status === "deactivated") {
      lines.push(`- [x] Harvest: deactivated automatically (user ${o.harvestId})`);
    } else if (h?.status === "not-found") {
      lines.push(`- [ ] Harvest: user ${o.harvestId} was not found by the API, so check Harvest > Team by hand`);
    } else {
      const why = h && h.status === "refused" ? `: ${h.detail}` : "";
      lines.push(`- [ ] Harvest: automatic deactivation failed${why}. Archive the person in Harvest > Team`);
    }
  }
  if (o.githubUsername) {
    const g = o.github;
    const people = `https://github.com/orgs/${GITHUB_ORG}/people`;
    if (g?.status === "removed") {
      lines.push(`- [x] GitHub: ${o.githubUsername} removed from the ${GITHUB_ORG} org automatically`);
    } else if (g?.status === "not-found") {
      lines.push(
        `- [ ] GitHub: ${o.githubUsername} is neither a member nor an outside collaborator of ${GITHUB_ORG}. Check they haven't been renamed: ${people}`,
      );
    } else {
      const why = g && g.status === "refused" ? `: ${g.detail}` : "";
      lines.push(`- [ ] GitHub: automatic removal of ${o.githubUsername} failed${why}. Remove them at ${people}`);
    }
  }
  if (o.slackId) {
    lines.push(
      `- [ ] Slack: deactivate member ${o.slackId} (Workspace settings > Manage members; no API on our plan)`,
    );
  }
  if (o.notionId) {
    lines.push("- [ ] Notion: remove from the workspace (Settings > Members; no API outside Enterprise)");
  }
  if (o.zapierId) {
    lines.push(
      "- [ ] Zapier: remove from the team and reassign their Zaps and connections (Settings > Members; no API on our plan)",
    );
  }
  for (const a of ID_CHECK) {
    const id = a.id(o);
    if (id) lines.push(`- [ ] ${a.name}: ${a.how} (user ${id})`);
  }
  for (const a of ALWAYS_CHECK) lines.push(`- [ ] ${a.name}: ${a.how}`);
  return lines.join("\n");
}

export function slackText(o: Offboarding, taskUrl: string | null): string {
  const todo = manualAccounts(o);
  const auto = [
    o.harvest?.status === "deactivated" ? " Harvest was deactivated automatically." : "",
    o.github?.status === "removed" ? " GitHub access was removed automatically." : "",
  ].join("");
  const rest = todo.length
    ? ` Still to do by hand: ${todo.join(", ")}.`
    : " Nothing left to do by hand.";
  const link = taskUrl ? ` <${taskUrl}|Offboarding task>` : "";
  return `Automated offboarding ran for ${o.name} (${o.email}).${auto}${rest}${link}`;
}

function notionPageUrl(page: any): string | null {
  const url = str(page?.url);
  if (url) return url;
  const id = str(page?.id);
  return id ? `https://www.notion.so/${id.replace(/-/g, "")}` : null;
}

// --- Workflow ------------------------------------------------------------------

const workflow = defineDurable("gws-suspended-user-offboarding", async (ctx, rawInput) => {
  const payload = normalizeInput(rawInput) as any;

  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload");
    return { skipped: "empty-payload" };
  }

  // Google Admin Directory user object. A payload with content but no usable
  // email is a shape we failed to understand: throw so it surfaces.
  const email = cleanEmail(payload?.primaryEmail);
  if (!email) {
    throw new Error(
      `Unrecognized Updated User payload (no valid primaryEmail); keys: ${Object.keys(payload ?? {}).join(", ")}`,
    );
  }

  // Updated User fires on every change to any user. Only a suspension matters,
  // and this guard costs nothing.
  if (!isSuspended(payload?.suspended)) {
    console.log(`skipping ${email}: not suspended`);
    return { skipped: "not-suspended", email };
  }

  // --- 1. Active row in the Internal User IDs Table (free) -------------------
  const found = await ctx.step("find-active-user", async () =>
    sdk.listTableRecords({
      table: USER_ID_TABLE,
      keyMode: "ids",
      filters: [{ fieldKey: "f2", operator: "exact", value: email }],
      pageSize: 10,
    }),
  );
  const row = (found?.data ?? []).find((r: any) => isTrue(r?.data?.f10)) ?? null;
  if (!row) {
    // Not tracked, or already offboarded (Active is set false at the end of a
    // run, so a later edit to a suspended user lands here for free).
    console.log(`skipping ${email}: no active Internal User IDs row`);
    return { skipped: "no-active-row", email };
  }

  const d = row.data ?? {};
  const name =
    [str(d.f13), str(d.f14)].filter(Boolean).join(" ") ||
    str(payload?.name?.fullName) ||
    email;
  const o: Offboarding = {
    email,
    name,
    slackId: str(d.f3),
    harvestId: str(d.f4),
    notionId: str(d.f6),
    zapierId: str(d.f7),
    lovableId: str(d.f16),
    supercutId: str(d.f17),
    calcomId: str(d.f18),
    githubUsername: str(d.f20),
    harvest: null,
    github: null,
  };

  // --- 2. Harvest: deactivate (1 task) -----------------------------------------
  // Replaying the PATCH on an already-inactive user is harmless. A 4xx means
  // Harvest refused and nothing changed: return it so it lands on the task
  // instead of exhausting retries and losing Harvest's message.
  if (o.harvestId) {
    const harvestId = o.harvestId;
    o.harvest = await ctx.step("harvest-deactivate", async (): Promise<HarvestOutcome> => {
      const res = await sdk.fetch(`${HARVEST_API}/users/${encodeURIComponent(harvestId)}`, {
        method: "PATCH",
        connection: HARVEST_CONNECTION,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_active: false }),
      });
      if (res.ok) return { status: "deactivated" };
      if (res.status === 404) return { status: "not-found" };
      const text = (await res.text()).slice(0, 300);
      if (res.status >= 400 && res.status < 500) return { status: "refused", detail: `${res.status} ${text}` };
      throw new Error(`[Harvest] PATCH /users/${harvestId} -> ${res.status}: ${text}`);
    });
  }

  // --- 2b. GitHub: remove from the org (1 task) --------------------------------
  // DELETE memberships removes a member and also cancels a pending invitation.
  // 404 means neither, so try the outside collaborators list. A failed call is
  // free, so this is 1 task whichever one lands. A 4xx goes on the checklist
  // rather than failing the run: the rest of the offboarding still has to happen.
  if (o.githubUsername) {
    const username = cleanGithubUsername(o.githubUsername);
    if (!username) {
      o.github = { status: "refused", detail: "the Table value is not a valid GitHub username" };
    } else {
      o.github = await ctx.step("github-remove", async (): Promise<GithubOutcome> => {
        for (const list of ["memberships", "outside_collaborators"]) {
          const res = await sdk.fetch(`${GITHUB_ORG_API}/${list}/${encodeURIComponent(username)}`, {
            method: "DELETE",
            connection: GITHUB_CONNECTION,
            headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
          });
          const verdict = classifyGithubDelete(res.status);
          if (verdict === "removed") return { status: "removed" };
          if (verdict === "not-found") continue;
          const text = (await res.text()).slice(0, 300);
          if (verdict === "refused") return { status: "refused", detail: `${res.status} ${text}` };
          throw new Error(`[GitHub] DELETE ${list}/${username} -> ${res.status}: ${text}`);
        }
        return { status: "not-found" };
      });
    }
  }

  // --- 3. One Notion task with the checklist ------------------------------------
  const clock = await ctx.step("clock", async () => {
    const now = new Date();
    return {
      iso: now.toISOString(),
      // en-CA formats as YYYY-MM-DD.
      today: new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(now),
    };
  });

  const todo = manualAccounts(o);
  const props: Record<string, unknown> = {
    "properties|||Task name|||title": `Offboard ${name}`,
    "properties|||Due date|||date__start": clock.today,
    "properties|||Status|||status": todo.length ? "Not started" : "Done",
    "properties|||Task type|||multi_select": ["Security", "Offboarding"],
    "properties|||Assignee|||people": [DENNIS_NOTION_USER],
  };

  // Repo rule 5: apply the Tasks default template; fall back only on the
  // no-default-template error, caught inside the step.
  const created = await ctx.step("create-task", async () => {
    const inputs = { datasource: TASKS_DS, ...props };
    try {
      return await sdk.runAction({
        appKey: "NotionCLIAPI",
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs: { ...inputs, template_mode: "default" },
      });
    } catch (err) {
      if (!/no default template/i.test(String((err as Error)?.message ?? err))) throw err;
      return await sdk.runAction({
        appKey: "NotionCLIAPI",
        actionType: "write",
        actionKey: "create_database_item",
        connection: NOTION_CONNECTION,
        inputs,
      });
    }
  });
  const page = firstResult(created);
  const pageId = str(page?.id);
  if (!pageId) throw new Error("Notion task creation returned no page id");
  const taskUrl = notionPageUrl(page);

  // A template and inline content are exclusive, so the checklist is a second call.
  const body = taskBody(o);
  await ctx.step("task-checklist", async () =>
    sdk.runAction({
      appKey: "NotionCLIAPI",
      actionType: "write",
      actionKey: "page_content",
      connection: NOTION_CONNECTION,
      inputs: { page_id: pageId, content: body, content_format: "markdown" },
    }),
  );

  // --- 4. Mark the row inactive (free), then tell Dennis -----------------------
  const rowId = String(row.id);
  await ctx.step("mark-row-inactive", async () =>
    sdk.updateTableRecords({
      table: USER_ID_TABLE,
      keyMode: "ids",
      records: [{ id: rowId, data: { f10: false, f11: clock.iso } }],
    }),
  );

  const text = slackText(o, taskUrl);
  await ctx.step("slack-dm-dennis", async () =>
    sdk.runAction({
      appKey: "SlackCLIAPI",
      actionType: "write",
      actionKey: "direct_message",
      connection: SLACK_CONNECTION,
      inputs: {
        channel: SLACK_DM_TARGET,
        text,
        send_multi: "no",
        as_bot: "yes",
        add_edit_link: "no",
        unfurl: "no",
        link_names: "yes",
      },
    }),
  );

  console.log(`offboarded ${email}: harvest=${o.harvest?.status ?? "n/a"}, github=${o.github?.status ?? "n/a"}, manual=${todo.join(",") || "none"}`);
  return {
    email,
    tableRowId: rowId,
    harvest: o.harvest?.status ?? "no-harvest-id",
    github: o.github?.status ?? "no-github-username",
    manual: todo,
    taskPageId: pageId,
    taskUrl,
  };
});

export default workflow;
