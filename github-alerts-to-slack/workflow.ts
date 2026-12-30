// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/github-alerts-to-slack
//
// Posts to #zap-alerts for the few GitHub events worth interrupting someone for.
//
// Published once per poll from this one file. Each deployment's free
// API by Zapier poll does ALL the filtering in its `response_filter` (zap.json),
// so a run only starts for an event that should be posted, and tags the item
// with `alert`, which picks the wording here. To add a condition: add a
// deployment with its own poll, and a case in `alertText` if the wording is new.
// Failed runs need one deployment per repo: GitHub has no org-wide run list. The
// publisher only creates a new deployment when this file changes too.
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
const SLACK_CONNECTION = "slack_wf";
/** #zap-alerts. By ID, so a rename doesn't matter. */
const SLACK_CHANNEL = "C08HDR2RJ6Q";

// --- Pure helpers ------------------------------------------------------------

/** The trigger pipeline can deliver input double-encoded; a manual run delivers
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

function text(v: unknown): string | null {
  if (typeof v === "number") return String(v);
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** PR titles, branch and workflow names are other people's text: escape them so
 *  they can't form a link or an @channel mention, and keep them on one line. */
export function escapeSlack(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** The Slack text, or null when the item isn't a shape we know. */
export function alertText(item: any): string | null {
  const repo = text(item?.repo);
  const url = text(item?.url);
  if (!repo || !url || !/^https:\/\/github\.com\/[^\s|<>]+$/.test(url)) return null;

  const title = escapeSlack(text(item.title) ?? "(no title)");
  const actor = escapeSlack(text(item.actor) ?? "someone");
  const where = escapeSlack(repo);

  switch (item.alert) {
    case "pr_opened":
    case "pr_merged": {
      const number = text(item.number);
      if (!number) return null;
      const link = `<${url}|#${number} ${title}>`;
      if (item.alert === "pr_opened") {
        return `:new: *${actor}* opened a PR in ${where}: ${link}`;
      }
      const author = text(item.author);
      const by = author && author !== text(item.actor) ? ` (opened by ${escapeSlack(author)})` : "";
      return `:twisted_rightwards_arrows: *${actor}* merged a PR in ${where}: ${link}${by}`;
    }
    case "workflow_failed": {
      const workflow = escapeSlack(text(item.workflow) ?? "A workflow");
      const outcome =
        item.conclusion === "timed_out"
          ? "timed out"
          : item.conclusion === "startup_failure"
            ? "failed to start"
            : "failed";
      const attempt = Number(item.attempt) > 1 ? `, attempt ${Number(item.attempt)}` : "";
      const branch = text(item.branch);
      const on = branch ? ` on ${escapeSlack(branch)}` : "";
      return `:x: *${workflow}* ${outcome} in ${where}: <${url}|${title}>${on} (started by ${actor}${attempt})`;
    }
    default:
      return null;
  }
}

// --- Workflow ------------------------------------------------------------------

const workflow = defineDurable("github-alerts-to-slack", async (ctx, rawInput) => {
  const item = normalizeInput(rawInput) as any;

  if (isEmptyPing(item)) {
    console.log("skipping: empty payload");
    return { skipped: "empty-payload" };
  }

  const message = alertText(item);
  if (!message) {
    throw new Error(
      `Unrecognized GitHub alert item (alert: ${String(item?.alert)}); keys: ${Object.keys(item ?? {}).join(", ")}`,
    );
  }

  await ctx.step("post-to-zap-alerts", async () =>
    sdk.runAction({
      appKey: "SlackCLIAPI",
      actionType: "write",
      actionKey: "channel_message",
      connection: SLACK_CONNECTION,
      inputs: {
        channel: SLACK_CHANNEL,
        text: message,
        as_bot: "yes",
        add_app_to_channel: "yes",
        username: "GitHub alerts",
        icon: ":octopus:",
        add_edit_link: "no",
        unfurl: "no",
        link_names: "no",
      },
    }),
  );
  console.log(`posted ${item.alert}: ${item.url}`);
  return { posted: true, alert: item.alert, url: item.url };
});

export default workflow;
