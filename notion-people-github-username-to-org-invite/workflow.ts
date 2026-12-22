// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/notion-people-github-username-to-org-invite
//
// A team member enters their GitHub username on their own row of Notion's
// People database. This mirrors it to their row in the "Internal User IDs"
// Zapier Table (which gws-suspended-user-offboarding and
// github-org-access-check read) and invites them to the work-flowers GitHub
// org and its workFlowers team.
//
// People also holds clients (guests) and former members, and each person can
// edit their own row, so the value is never trusted on its own: only someone
// whose Table row is Active is recorded or invited, and existing org members
// are never written to (that could demote the org's only admin).
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
/** Zapier Table "Internal User IDs". keyMode "ids": f2 Email, f6 Notion User
 *  ID, f10 Active, f13/f14 First/Last Name, f15 Notion People Page ID, f20
 *  GitHub Username. */
const USER_ID_TABLE = "01JM3J9SG5X6S8GBSSC8AS28AT";

const NOTION_CONNECTION = "notion_wf";
const NOTION_VERSION = "2026-12-01";
/** People property, created 2026-12-22. */
const USERNAME_PROPERTY = "GitHub Username";

const GITHUB_CONNECTION = "github_api";
const GITHUB_API = "https://api.github.com";
const GITHUB_ORG = "work-flowers";
/** Team "workFlowers team" (slug workflowers-team): carries the repo access. */
const GITHUB_TEAM_ID = 21284700;
const GITHUB_HEADERS = {
  Accept: "application/vnd.github+json",
  "Content-Type": "application/json",
  "X-GitHub-Api-Version": "2022-11-28",
};
const PEOPLE_URL = `https://github.com/orgs/${GITHUB_ORG}/people`;

const SLACK_CONNECTION = "slack_wf";
/** Dennis's Slack user id (a DM, not a channel). */
const SLACK_DM_TARGET = "U07SZ8SA760";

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
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** GitHub usernames: letters, digits and hyphens, at most 39, case-insensitive.
 *  Accepts a pasted "@name" or profile URL. Same rule as
 *  gws-suspended-user-offboarding and github-org-access-check; change all
 *  three together. */
export function cleanGithubUsername(v: unknown): string | null {
  const s = str(v)
    ?.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/^@/, "")
    .replace(/\/$/, "");
  return s && /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(s) ? s : null;
}

export function sameUsername(a: unknown, b: unknown): boolean {
  const x = cleanGithubUsername(a);
  const y = cleanGithubUsername(b);
  return !!x && !!y && x.toLowerCase() === y.toLowerCase();
}

/** Zapier Tables booleans come back as true/false; be lenient with strings. */
function isTrue(v: unknown): boolean {
  return v === true || v === "true" || v === 1;
}

const bareId = (v: unknown) => str(v)?.replace(/-/g, "").toLowerCase() ?? null;

export type Person = { pageId: string; name: string | null; userId: string | null; email: string | null; username: string | null };

/** The parts of a raw Notion People page this Zap reads. */
export function readPerson(page: any): Person {
  const props = page?.properties ?? {};
  const text = (p: any) => str((p?.rich_text ?? p?.title ?? []).map((t: any) => t?.plain_text ?? "").join(""));
  const user = props.Person?.people?.[0];
  if (!props[USERNAME_PROPERTY]) {
    throw new Error(`People page ${page?.id} has no "${USERNAME_PROPERTY}" property. Was it renamed or removed?`);
  }
  return {
    pageId: page.id,
    name: text(props.Name),
    userId: str(user?.id),
    email: str(user?.person?.email)?.toLowerCase() ?? null,
    username: text(props[USERNAME_PROPERTY]),
  };
}

export type Row = { id: string; data?: Record<string, unknown> };

/** The person's Table row: the cached People page id first, then their Notion
 *  user id, then the account email Notion holds (not editable by them). */
export function findRow(rows: Row[], p: Person): Row | null {
  const by = (field: string, value: string | null) =>
    value ? rows.find((r) => bareId(r.data?.[field]) === bareId(value)) : undefined;
  return (
    by("f15", p.pageId) ??
    by("f6", p.userId) ??
    (p.email ? rows.find((r) => str(r.data?.f2)?.toLowerCase() === p.email) : undefined) ??
    null
  );
}

/** What a membership lookup means. "none" = neither a member nor invited. */
export type Membership = "active" | "pending" | "none";

export type Plan =
  | { action: "invite" | "invite-replacing-pending" | "record-only" }
  | { action: "hold"; reason: string };

/** Decide what to do about a username that isn't on the Table row yet. */
export function plan(next: string, nextState: Membership, prev: string | null, prevState: Membership): Plan {
  if (prev && prevState === "active") {
    return {
      action: "hold",
      reason: `${prev} is still a member of the org. If ${next} should replace it, remove ${prev} from GitHub first, then update the Internal User IDs Table and invite ${next} by hand`,
    };
  }
  if (nextState !== "none") return { action: "record-only" };
  return { action: prevState === "pending" ? "invite-replacing-pending" : "invite" };
}

export type InviteOutcome = { status: "invited" } | { status: "already" } | { status: "refused"; detail: string };

/** Slack links use <>, so a value typed by someone else can't carry them. */
const safe = (s: string) => s.replace(/[<>&`*_~|\n]/g, " ").slice(0, 80);

export function needsHandText(who: string, username: string, why: string): string {
  return `GitHub invite not sent for ${safe(who)} (username entered in Notion: ${safe(username)}). ${why}. <${PEOPLE_URL}|GitHub org members>`;
}

export function invitedText(who: string, username: string, replaced: string | null): string {
  const old = replaced ? ` The pending invite to ${safe(replaced)}, the username entered before, was cancelled.` : "";
  return `Invited ${safe(who)} to the ${GITHUB_ORG} GitHub org and team as <https://github.com/${username}|${username}>.${old} The invite expires in 7 days.`;
}

// --- Workflow ------------------------------------------------------------------

const workflow = defineDurable("notion-people-github-username-to-org-invite", async (ctx, rawInput) => {
  const payload = normalizeInput(rawInput) as any;
  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload");
    return { skipped: "empty-payload" };
  }
  const pageId = str(payload?.id);
  if (!pageId) {
    throw new Error(`Unrecognized People payload (no page id); keys: ${Object.keys(payload ?? {}).join(", ")}`);
  }

  // Someone may still be typing, and half a username can be a stranger's
  // account. Wait, then read what the page says now (1 task).
  await ctx.wait("let-typing-finish", 120);
  const page = await ctx.step("read-people-page", async () => {
    const res = await sdk.fetch(`https://api.notion.com/v1/pages/${encodeURIComponent(pageId)}`, {
      connection: NOTION_CONNECTION,
      headers: { "Notion-Version": NOTION_VERSION },
    });
    if (!res.ok) throw new Error(`[Notion] GET /pages/${pageId} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as any;
  });
  const person = readPerson(page);

  if (!person.username) {
    // Offboarding needs the Table's username to remove someone, so clearing
    // the Notion value never clears it there.
    console.log("skipping: username cleared; the Table keeps the last one");
    return { skipped: "username-cleared", pageId };
  }

  // The whole Table is a few dozen rows, and reading it is free.
  const rows = await ctx.step("read-user-id-rows", async () => {
    const all: Row[] = [];
    for await (const r of sdk.listTableRecords({ table: USER_ID_TABLE, keyMode: "ids", pageSize: 100 }).items()) {
      all.push({ id: r.id, data: r.data as Record<string, unknown> });
    }
    return all;
  });
  const row = findRow(rows, person);
  const d = row?.data ?? {};
  const who = [str(d.f13), str(d.f14)].filter(Boolean).join(" ") || person.name || person.email || "someone";

  if (row && sameUsername(d.f20, person.username)) {
    console.log(`skipping: ${person.username} is already on row ${row.id}`);
    return { skipped: "already-recorded", tableRowId: row.id };
  }

  // Every path that stops short of an invite tells Dennis why.
  const hold = async (reason: string, why: string) => {
    await ctx.step("slack-dm-not-invited", async () =>
      sdk.runAction({
        appKey: "SlackCLIAPI",
        actionType: "write",
        actionKey: "direct_message",
        connection: SLACK_CONNECTION,
        inputs: {
          channel: SLACK_DM_TARGET,
          text: needsHandText(who, person.username as string, why),
          send_multi: "no",
          as_bot: "yes",
          add_edit_link: "no",
          unfurl: "no",
          link_names: "yes",
        },
      }),
    );
    console.log(`not invited: ${reason}`);
    return { invited: false, reason, pageId, tableRowId: row?.id ?? null };
  };

  if (!row) return hold("no-row", "They have no row in the Internal User IDs Table, so they aren't tracked as a team member");
  if (!isTrue(d.f10)) return hold("inactive-row", "Their Internal User IDs row isn't active");

  const typed = cleanGithubUsername(person.username);
  if (!typed) return hold("invalid-username", "That isn't a valid GitHub username. Ask them to correct it on their Notion profile");
  if (rows.some((r) => r.id !== row.id && sameUsername(r.data?.f20, typed)))
    return hold("username-on-another-row", "Another person's Internal User IDs row already has that username");

  const user = await ctx.step("find-github-user", async () => {
    const res = await sdk.fetch(`${GITHUB_API}/users/${encodeURIComponent(typed)}`, {
      connection: GITHUB_CONNECTION,
      headers: GITHUB_HEADERS,
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`[GitHub] GET /users/${typed} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const u = (await res.json()) as any;
    return { id: Number(u.id), login: String(u.login), type: String(u.type) };
  });
  if (!user) return hold("no-such-user", "GitHub has no account with that username. Ask them to correct it on their Notion profile");
  if (user.type !== "User") return hold("not-a-person", "That's an organization on GitHub, not a person's account");

  const prev = cleanGithubUsername(d.f20);
  const states = await ctx.step("check-memberships", async () => {
    const check = async (login: string): Promise<Membership> => {
      const res = await sdk.fetch(`${GITHUB_API}/orgs/${GITHUB_ORG}/memberships/${encodeURIComponent(login)}`, {
        connection: GITHUB_CONNECTION,
        headers: GITHUB_HEADERS,
      });
      if (res.status === 404) return "none";
      if (!res.ok) throw new Error(`[GitHub] GET membership ${login} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return ((await res.json()) as any).state === "active" ? "active" : "pending";
    };
    return { next: await check(user.login), prev: prev ? await check(prev) : ("none" as Membership) };
  });
  const todo = plan(user.login, states.next, prev, states.prev);
  if (todo.action === "hold") return hold("previous-account-still-a-member", todo.reason);

  // A mistyped name can belong to a stranger: cancel that invite before the
  // Table forgets who it went to. DELETE on a pending membership cancels it.
  if (prev && todo.action === "invite-replacing-pending") {
    await ctx.step("cancel-previous-invite", async () => {
      const res = await sdk.fetch(`${GITHUB_API}/orgs/${GITHUB_ORG}/memberships/${encodeURIComponent(prev)}`, {
        method: "DELETE",
        connection: GITHUB_CONNECTION,
        headers: GITHUB_HEADERS,
      });
      // 404 = already gone, which is where we want to end up on a retry.
      if (!res.ok && res.status !== 404)
        throw new Error(`[GitHub] DELETE membership ${prev} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return { status: res.status };
    });
  }

  // Record first, invite second: nobody gets access offboarding can't see.
  await ctx.step("record-username", async () =>
    sdk.updateTableRecords({
      table: USER_ID_TABLE,
      keyMode: "ids",
      records: [{ id: row.id, data: { f20: user.login } }],
    }),
  );
  if (todo.action === "record-only") {
    console.log(`${user.login} already has a ${states.next} membership; recorded on row ${row.id}`);
    return { invited: false, reason: `already-${states.next}`, login: user.login, tableRowId: row.id };
  }

  const outcome = await ctx.step("invite-to-org", async (): Promise<InviteOutcome> => {
    const res = await sdk.fetch(`${GITHUB_API}/orgs/${GITHUB_ORG}/invitations`, {
      method: "POST",
      connection: GITHUB_CONNECTION,
      headers: GITHUB_HEADERS,
      body: JSON.stringify({ invitee_id: user.id, role: "direct_member", team_ids: [GITHUB_TEAM_ID] }),
    });
    if (res.status === 201) return { status: "invited" };
    const text = (await res.text()).slice(0, 300);
    if (res.status === 422) {
      // Also what a retry, or a second delivery of the same edit, gets after
      // the first call went through.
      const now = await sdk.fetch(`${GITHUB_API}/orgs/${GITHUB_ORG}/memberships/${encodeURIComponent(user.login)}`, {
        connection: GITHUB_CONNECTION,
        headers: GITHUB_HEADERS,
      });
      if (now.ok) return { status: "already" };
    }
    // Refused and nothing changed: report it rather than burn retries on it.
    if (res.status >= 400 && res.status < 500 && res.status !== 429)
      return { status: "refused", detail: `GitHub answered ${res.status}: ${safe(text)}` };
    throw new Error(`[GitHub] POST invitations -> ${res.status}: ${text}`);
  });
  if (outcome.status === "refused") return hold("github-refused", outcome.detail);
  if (outcome.status === "already") {
    return { invited: false, reason: "already-invited", login: user.login, tableRowId: row.id };
  }

  await ctx.step("slack-dm-invited", async () =>
    sdk.runAction({
      appKey: "SlackCLIAPI",
      actionType: "write",
      actionKey: "direct_message",
      connection: SLACK_CONNECTION,
      inputs: {
        channel: SLACK_DM_TARGET,
        text: invitedText(who, user.login, todo.action === "invite-replacing-pending" ? prev : null),
        send_multi: "no",
        as_bot: "yes",
        add_edit_link: "no",
        unfurl: "no",
        link_names: "yes",
      },
    }),
  );
  return { invited: true, login: user.login, tableRowId: row.id };
});

export default workflow;
