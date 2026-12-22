// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/github-org-access-check
//
// Tells Dennis when someone gets access to the work-flowers GitHub org and no
// active row in the "Internal User IDs" Zapier Table carries their username, so
// offboarding (gws-suspended-user-offboarding) never misses a GitHub account.
//
// Published twice from this one file, once per GitHub list: org members and
// outside collaborators. Each deployment's poll adds an `access` field saying
// which list the item came from. GitHub's lists hold no email, so a username
// can't be matched to a person here: it is entered by hand at onboarding.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
/** Zapier Table "Internal User IDs". keyMode "ids": f2 Email, f10 Active,
 *  f13/f14 First/Last Name, f20 GitHub Username. */
const USER_ID_TABLE = "01JM3J9SG5X6S8GBSSC8AS28AT";
const TABLE_URL = `https://tables.zapier.com/app/tables/t/${USER_ID_TABLE}`;
const GITHUB_ORG = "work-flowers";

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

/** GitHub usernames: letters, digits and hyphens, at most 39, case-insensitive.
 *  Accepts a pasted "@name" or profile URL. Same rule as
 *  gws-suspended-user-offboarding; change both together. */
export function cleanGithubUsername(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/^@/, "")
    .replace(/\/$/, "");
  return /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(s) ? s : null;
}

/** Zapier Tables booleans come back as true/false; be lenient with strings. */
function isTrue(v: unknown): boolean {
  return v === true || v === "true" || v === 1;
}

export type Row = { id: string; data?: Record<string, unknown> };

/** The Table filter is a "contains", so confirm the whole username here. An
 *  active row wins over an inactive one. */
export function matchRow(rows: Row[], login: string): { row: Row; active: boolean } | null {
  const same = rows.filter((r) => cleanGithubUsername(r?.data?.f20)?.toLowerCase() === login.toLowerCase());
  const active = same.find((r) => isTrue(r.data?.f10));
  if (active) return { row: active, active: true };
  return same[0] ? { row: same[0], active: false } : null;
}

/** The Slack text, or null when the person is tracked and nothing is wrong. */
export function alertText(login: string, access: string, match: ReturnType<typeof matchRow>): string | null {
  if (match?.active) return null;
  const outside = access === "outside_collaborator";
  const who = `<https://github.com/${login}|${login}>`;
  const what = outside
    ? `${who} is now an outside collaborator on a ${GITHUB_ORG} GitHub repo`
    : `${who} is now a member of the ${GITHUB_ORG} GitHub org`;
  const page = `https://github.com/orgs/${GITHUB_ORG}/${outside ? "outside-collaborators" : "people"}`;
  if (match) {
    const d = match.row.data ?? {};
    const name = [d.f13, d.f14].filter(Boolean).join(" ") || String(d.f2 ?? "an unnamed row");
    return `${what}, but their <${TABLE_URL}|Internal User IDs> row (${name}) is inactive. If they were offboarded, <${page}|remove their access>.`;
  }
  return (
    `${what}, and no row in <${TABLE_URL}|Internal User IDs> has that username. ` +
    `If they're on the team, enter it as the GitHub Username on their Notion People profile so offboarding removes them. ` +
    `If they're a client, there's nothing to do. Otherwise, <${page}|check their access>.`
  );
}

// --- Workflow ------------------------------------------------------------------

const workflow = defineDurable("github-org-access-check", async (ctx, rawInput) => {
  const payload = normalizeInput(rawInput) as any;

  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload");
    return { skipped: "empty-payload" };
  }

  const login = cleanGithubUsername(payload?.login);
  const access = payload?.access;
  if (!login || (access !== "member" && access !== "outside_collaborator")) {
    throw new Error(
      `Unrecognized GitHub access payload (needs login and access); keys: ${Object.keys(payload ?? {}).join(", ")}`,
    );
  }

  const found = await ctx.step("find-user-row", async () =>
    sdk.listTableRecords({
      table: USER_ID_TABLE,
      keyMode: "ids",
      filters: [{ fieldKey: "f20", operator: "icontains", value: login }],
      pageSize: 50,
    }),
  );
  const match = matchRow((found?.data ?? []) as Row[], login);
  const text = alertText(login, access, match);
  if (!text) {
    console.log(`${login} (${access}) is on active row ${match?.row.id}`);
    return { login, access, tracked: true, tableRowId: match?.row.id ?? null };
  }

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
  console.log(`alerted: ${login} (${access}), row ${match ? "inactive" : "missing"}`);
  return { login, access, tracked: false, reason: match ? "inactive-row" : "no-row" };
});

export default workflow;
