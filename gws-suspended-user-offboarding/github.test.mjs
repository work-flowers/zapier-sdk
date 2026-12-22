// node --experimental-strip-types --test github.test.mjs (needs the pinned deps installed)
import test from "node:test";
import assert from "node:assert/strict";
import { classifyGithubDelete, cleanGithubUsername, manualAccounts, slackText, taskBody } from "./workflow.ts";

const person = (over = {}) => ({
  email: "octo@example.com", name: "Octo Cat", slackId: null, notionId: null, zapierId: null, harvestId: null,
  lovableId: null, supercutId: null, calcomId: null, githubUsername: "octocat", harvest: null, github: null, ...over,
});
const line = (o) => taskBody(o).split("\n").find((l) => l.includes("GitHub:"));

test("delete statuses", () => {
  assert.deepEqual([204, 404, 403, 422, 429, 500, 200].map(classifyGithubDelete),
    ["removed", "not-found", "refused", "refused", "retry", "retry", "retry"]);
});

test("removed: ticked, not on the manual list, in the DM", () => {
  const o = person({ github: { status: "removed" } });
  assert.match(line(o), /^- \[x\] GitHub: octocat removed/);
  assert.ok(!manualAccounts(o).includes("GitHub"));
  assert.match(slackText(o, null), /GitHub access was removed automatically/);
});

test("not found or refused: unticked and on the manual list", () => {
  for (const github of [{ status: "not-found" }, { status: "refused", detail: "403 nope" }]) {
    const o = person({ github });
    assert.match(line(o), /^- \[ \] GitHub/);
    assert.ok(manualAccounts(o).includes("GitHub"));
  }
  assert.match(line(person({ github: { status: "refused", detail: "403 nope" } })), /403 nope/);
});

test("no username on the row: GitHub is not mentioned", () => {
  const o = person({ githubUsername: null });
  assert.equal(line(o), undefined);
  assert.ok(!manualAccounts(o).includes("GitHub"));
});

test("an unusable username never reaches a DELETE", () => {
  assert.equal(cleanGithubUsername("../members/x"), null);
  assert.equal(cleanGithubUsername("https://github.com/Octo-Cat"), "Octo-Cat");
});
