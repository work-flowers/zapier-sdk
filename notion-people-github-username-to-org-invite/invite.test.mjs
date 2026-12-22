// node --experimental-strip-types --test invite.test.mjs (needs the pinned deps installed)
import test from "node:test";
import assert from "node:assert/strict";
import { cleanGithubUsername, findRow, invitedText, isEmptyPing, needsHandText, plan, readPerson, sameUsername } from "./workflow.ts";

const rich = (s) => ({ type: "rich_text", rich_text: s ? [{ plain_text: s }] : [] });
const page = (username, extra = {}) => ({
  id: "23091b07-11ac-8363-b9ce-814b8ece5d1e",
  properties: {
    Name: { type: "title", title: [{ plain_text: "Octo Cat" }] },
    Person: { type: "people", people: [{ id: "u-1", person: { email: "Octo@work.flowers" } }] },
    "GitHub Username": rich(username),
    ...extra,
  },
});

test("reads a People page; a cleared username is null; a missing property throws", () => {
  assert.deepEqual(readPerson(page("octocat")), {
    pageId: "23091b07-11ac-8363-b9ce-814b8ece5d1e", name: "Octo Cat", userId: "u-1", email: "octo@work.flowers", username: "octocat",
  });
  assert.equal(readPerson(page("")).username, null);
  assert.throws(() => readPerson(page("x", { "GitHub Username": undefined })), /renamed or removed/);
});

test("rows match on page id (dashes or not), then user id, then email", () => {
  const p = readPerson(page("octocat"));
  const byPage = { id: "1", data: { f15: "23091b0711ac8363b9ce814b8ece5d1e" } };
  const byUser = { id: "2", data: { f6: "u-1" } };
  const byEmail = { id: "3", data: { f2: "octo@work.flowers" } };
  assert.equal(findRow([byEmail, byUser, byPage], p).id, "1");
  assert.equal(findRow([byEmail, byUser], p).id, "2");
  assert.equal(findRow([byEmail], p).id, "3");
  assert.equal(findRow([{ id: "4", data: {} }], p), null);
  assert.equal(findRow([{ id: "4", data: {} }], { ...p, userId: null, email: null }), null);
});

test("usernames are cleaned and compared ignoring case; junk never matches junk", () => {
  assert.equal(cleanGithubUsername(" https://github.com/Octo-Cat/ "), "Octo-Cat");
  assert.equal(cleanGithubUsername("me@example.com"), null);
  assert.equal(sameUsername("@OctoCat", "octocat"), true);
  assert.equal(sameUsername(null, null), false);
});

test("plan: first entry invites, existing members are only recorded", () => {
  assert.equal(plan("new", "none", null, "none").action, "invite");
  assert.equal(plan("new", "active", null, "none").action, "record-only");
  assert.equal(plan("new", "pending", null, "none").action, "record-only");
});

test("plan: a corrected username replaces a dead or pending one, never a live one", () => {
  assert.equal(plan("new", "none", "typo", "none").action, "invite");
  assert.equal(plan("new", "none", "typo", "pending").action, "invite-replacing-pending");
  assert.equal(plan("new", "none", "old", "active").action, "hold");
  assert.equal(plan("new", "active", "old", "active").action, "hold");
  // Renamed on GitHub: the old name is gone and the new one is a member.
  assert.equal(plan("renamed", "active", "old", "none").action, "record-only");
});

test("typed text can't inject Slack links or mentions", () => {
  assert.doesNotMatch(needsHandText("A", "<!channel>", "Why"), /<!channel>/);
  assert.match(invitedText("A", "octocat", "octocta"), /octocta.*cancelled/);
});

test("empty pings skip, content does not", () => {
  for (const e of [{}, null, "", { querystring: {} }, '{"name":"","querystring":{}}', { data: { id: "" } }]) assert.equal(isEmptyPing(e), true);
  for (const c of [{ foo: "bar" }, { flag: false }]) assert.equal(isEmptyPing(c), false);
});
