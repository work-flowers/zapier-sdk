// node --experimental-strip-types --test access.test.mjs (needs the pinned deps installed)
import test from "node:test";
import assert from "node:assert/strict";
import { alertText, cleanGithubUsername, isEmptyPing, matchRow } from "./workflow.ts";

const row = (id, f20, f10, extra = {}) => ({ id, data: { f20, f10, ...extra } });

test("usernames are cleaned, junk is refused", () => {
  assert.equal(cleanGithubUsername(" @Octo-Cat "), "Octo-Cat");
  assert.equal(cleanGithubUsername("https://github.com/octocat/"), "octocat");
  for (const bad of ["", null, "a b", "a/b", "-a", "../x", "x".repeat(40), "me@example.com"])
    assert.equal(cleanGithubUsername(bad), null);
});

test("an active row matches case-insensitively and raises nothing", () => {
  const m = matchRow([row("1", "OctoCat", true)], "octocat");
  assert.equal(m.active, true);
  assert.equal(alertText("octocat", "member", m), null);
});

test("a longer username that contains this one is not a match", () => {
  assert.equal(matchRow([row("1", "octocat-2", true)], "octocat"), null);
});

test("active wins over inactive; inactive alone alerts", () => {
  const off = row("1", "octocat", false, { f13: "Octo", f14: "Cat" });
  assert.equal(matchRow([off, row("2", "octocat", true)], "octocat").row.id, "2");
  assert.match(alertText("octocat", "member", matchRow([off], "octocat")), /\(Octo Cat\) is inactive/);
});

test("untracked people alert, worded per list", () => {
  assert.match(alertText("octocat", "member", null), /member of the work-flowers/);
  assert.match(alertText("octocat", "member", null), /Notion People profile/);
  assert.match(alertText("octocat", "outside_collaborator", null), /outside collaborator/);
});

test("empty pings skip, content does not", () => {
  for (const e of [{}, null, "", { querystring: {} }, '{"name":"","querystring":{}}']) assert.equal(isEmptyPing(e), true);
  for (const c of [{ foo: "bar" }, { flag: false }]) assert.equal(isEmptyPing(c), false);
});
