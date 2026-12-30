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
const pull = (id, login) => ({ id, number: 7, title: "Fix it", html_url: url, user: { login } });
const event = (id, kind, login, author = "octocat") => ({
  id,
  event: kind,
  actor: { login },
  issue: { number: 7, title: "Fix it", html_url: url, user: { login: author } },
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

test("opened: others and bots pass, denchiuten doesn't", () => {
  const got = poll("github-pr-opened-to-slack", [
    pull(1, "denchiuten"),
    pull(2, "octocat"),
    pull(3, "github-actions[bot]"),
  ]);
  assert.deepEqual(got.map((g) => g.key), ["2", "3"]);
  assert.equal(alertText(got[0].item), `:new: *octocat* opened a PR in zapier-sdk: <${url}|#7 Fix it>`);
});

test("merged: judged by who merged, not who opened; other events are ignored", () => {
  const got = poll("github-pr-merged-to-slack", [
    event(1, "merged", "denchiuten", "octocat"),
    event(2, "merged", "octocat", "denchiuten"),
    event(3, "closed", "octocat"),
    event(4, "merged", "octocat", "octocat"),
    { id: 5, event: "merged", actor: null, issue: event(5, "merged", "x").issue },
  ]);
  assert.deepEqual(got.map((g) => g.key), ["2", "4", "5"]);
  assert.match(alertText(got[0].item), /^:twisted_rightwards_arrows: \*octocat\* merged .* \(opened by denchiuten\)$/);
  assert.doesNotMatch(alertText(got[1].item), /opened by/);
  assert.match(alertText(got[2].item), /\*someone\* merged/);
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
