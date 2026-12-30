// node --experimental-strip-types --test alerts.test.mjs (needs the pinned deps and jq)
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { alertText, isEmptyPing, normalizeInput } from "./workflow.ts";

const zap = JSON.parse(readFileSync(new URL("./zap.json", import.meta.url), "utf8"));

/** Run a deployment's real response_filter and dedupe_key over a GitHub response. */
function poll(name, response) {
  const { response_filter, dedupe_key } = zap.deployments.find((d) => d.name === name).trigger.params;
  const out = execFileSync("jq", ["-c", `${response_filter} | map({item: ., key: (${dedupe_key} | tostring)})`], {
    input: JSON.stringify(response),
    encoding: "utf8",
  });
  return JSON.parse(out);
}

const url = "https://github.com/work-flowers/zapier-sdk/pull/7";
const now = new Date().toISOString().slice(0, 19) + "Z";
const lastWeek = new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 19) + "Z";
const pull = (id, login, created_at = now, repo = "zapier-sdk") => ({
  id,
  number: 7,
  title: "Fix it",
  html_url: `https://github.com/work-flowers/${repo}/pull/7`,
  repository_url: `https://api.github.com/repos/work-flowers/${repo}`,
  created_at,
  user: { login },
});
const merge = (id, login, author = "octocat", mergedAt = now) => ({
  id,
  number: 7,
  title: "Fix it",
  url,
  mergedAt,
  mergedBy: login && { login },
  author: { login: author },
  repository: { name: "zapier-sdk" },
});
const run = (id, conclusion, extra = {}) => ({
  id,
  name: "Publish Zaps",
  display_title: "Fix it",
  html_url: `https://github.com/work-flowers/zapier-sdk/actions/runs/${id}`,
  head_branch: "main",
  conclusion,
  run_attempt: 1,
  triggering_actor: { login: "denchiuten" },
  ...extra,
});

test("opened: any repo, bots included; old PRs entering the results don't alert", () => {
  const got = poll("github-pr-opened-to-slack", {
    items: [pull(2, "octocat"), pull(3, "github-actions[bot]", now, "notion-workers"), pull(4, "octocat", lastWeek)],
  });
  assert.deepEqual(got.map((g) => g.key), ["2", "3"]);
  assert.equal(alertText(got[0].item), `:new: *octocat* opened a PR in zapier-sdk: <${url}|#7 Fix it>`);
  assert.match(alertText(got[1].item), /opened a PR in notion-workers/);
});

test("opened: the search leaves out denchiuten and covers the whole org", () => {
  const { query_params } = zap.deployments.find((d) => d.name === "github-pr-opened-to-slack").trigger.params;
  assert.ok(query_params.includes("q=org:work-flowers is:pr -author:denchiuten"));
});

test("merged: judged by who merged, not who opened; old merges don't alert", () => {
  const got = poll("github-pr-merged-to-slack", {
    data: {
      search: {
        nodes: [
          merge("a", "denchiuten"),
          merge("b", "octocat", "denchiuten"),
          merge("c", "octocat"),
          merge("d", null),
          merge("e", "octocat", "octocat", lastWeek),
        ],
      },
    },
  });
  assert.deepEqual(got.map((g) => g.key), ["b", "c", "d"]);
  assert.match(alertText(got[0].item), /^:twisted_rightwards_arrows: \*octocat\* merged .* \(opened by denchiuten\)$/);
  assert.doesNotMatch(alertText(got[1].item), /opened by/);
  assert.match(alertText(got[2].item), /\*someone\* merged/);
});

test("each failed-run poll labels the repo it reads", () => {
  const polls = zap.deployments.filter((d) => d.trigger.params.url.endsWith("/actions/runs"));
  assert.equal(polls.length, 4);
  for (const d of polls) {
    const [{ item }] = poll(d.name, { workflow_runs: [run(1, "failure")] });
    assert.equal(d.trigger.params.url, `https://api.github.com/repos/work-flowers/${item.repo}/actions/runs`);
  }
});

test("failed runs: failures only, and a failing re-run alerts again", () => {
  const got = poll("github-workflow-failed-to-slack", {
    workflow_runs: [
      run(1, "failure"),
      run(1, "failure", { run_attempt: 2 }),
      run(2, "success"),
      run(3, "cancelled"),
      run(4, "skipped"),
      run(5, null),
      run(6, "timed_out"),
      run(7, "startup_failure"),
    ],
  });
  assert.deepEqual(got.map((g) => g.key), ["1_1", "1_2", "6_1", "7_1"]);
  const texts = got.map((g) => alertText(g.item));
  assert.equal(
    texts[0],
    ":x: *Publish Zaps* failed in zapier-sdk: <https://github.com/work-flowers/zapier-sdk/actions/runs/1|Fix it> on main (started by denchiuten)",
  );
  assert.match(texts[1], /attempt 2\)$/);
  assert.match(texts[2], /timed out/);
  assert.match(texts[3], /failed to start/);
});

test("titles can't forge links or mentions", () => {
  const t = alertText({ alert: "pr_opened", repo: "zapier-sdk", number: 1, title: "<!channel> a & b\nc", url, actor: "x" });
  assert.ok(t.includes("&lt;!channel&gt; a &amp; b c"));
});

test("unknown shapes are refused, not posted", () => {
  for (const bad of [
    { foo: "bar" },
    { alert: "nope", repo: "r", url },
    { alert: "pr_opened", repo: "r", url },
    { alert: "pr_opened", repo: "r", number: 1, url: "https://evil.example/x" },
    "text",
  ])
    assert.equal(alertText(bad), null);
});

test("empty pings", () => {
  for (const p of [{}, null, "", { querystring: {} }, { name: "", querystring: {} }, '{"name":"","querystring":{}}', { data: { id: "" } }])
    assert.equal(isEmptyPing(normalizeInput(p)), true);
  for (const p of [{ foo: "bar" }, { flag: false }, { data: { id: "", x: [1] } }])
    assert.equal(isEmptyPing(normalizeInput(p)), false);
});
