// Offline checks of the page comment: who it mentions, and that a rejected
// mention never loses the comment. No Zapier calls, no credentials. Run with
// `npm test` from this directory. Same stubbing as payload.test.mjs, with
// sdk.fetch replaced by a recorder.
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
let src = readFileSync(join(here, "workflow.ts"), "utf8");
src = src
  .replace('import { createZapierSdk } from "@zapier/zapier-sdk";', "const createZapierSdk = (..._a: any[]) => ((globalThis as any).fakeSdkRef = { fetch: (...a: any[]) => (globalThis as any).fakeFetch(...a) } as any);")
  .replace('import { defineDurable } from "@zapier/zapier-durable";', "const defineDurable = (_n: string, run: any) => run;");
src += "\nexport { extractClickerId, normalizeInput, postPageComment };\n";
const dir = mkdtempSync(join(tmpdir(), "comment-test-"));
writeFileSync(join(dir, "h.ts"), src);
const mod = await import(pathToFileURL(join(dir, "h.ts")).href);
rmSync(dir, { recursive: true, force: true });
const { extractClickerId, normalizeInput, postPageComment, default: run } = mod;

const PAGE = "43091b07-11ac-8135-828a-cba1ddccc293";
const USER = "11111111-2222-4333-8444-555555555555";
const mention = { type: "mention", mention: { type: "user", user: { id: USER } } };

/** Answer each fetch from `replies` (a status, or an Error to throw); record the bodies. */
function fake(...replies) {
  const sent = [];
  globalThis.fakeFetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return new Response("{}", { status: r });
  };
  return sent;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok ${name}`);
}

await test("clicker comes from source.user_id, also double-encoded", () => {
  const p = { data: { id: PAGE, last_edited_by: { id: "someone-else" } }, source: { type: "automation", user_id: USER } };
  assert.equal(extractClickerId(p), USER);
  assert.equal(extractClickerId(normalizeInput(JSON.stringify(p))), USER);
});

await test("no clicker on a replay, and never last_edited_by", () => {
  assert.equal(extractClickerId(PAGE), "");
  assert.equal(extractClickerId({ pageId: PAGE }), "");
  assert.equal(extractClickerId({ data: { id: PAGE, last_edited_by: { id: USER } }, source: { type: "automation" } }), "");
});

await test("mention first, then the text", async () => {
  const sent = fake(200);
  await postPageComment(PAGE, "No draft was created.", USER);
  assert.deepEqual(sent, [
    { parent: { page_id: PAGE }, rich_text: [mention, { type: "text", text: { content: " No draft was created." } }] },
  ]);
});

await test("no clicker posts plain text", async () => {
  const sent = fake(200);
  await postPageComment(PAGE, "Why.", "");
  assert.deepEqual(sent[0].rich_text, [{ type: "text", text: { content: "Why." } }]);
});

for (const status of [400, 404]) {
  await test(`mention rejected with ${status}: posted again without it`, async () => {
    const sent = fake(status, 200);
    await postPageComment(PAGE, "Why.", USER);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].rich_text, [{ type: "text", text: { content: "Why." } }]);
  });
}

await test("no second post where the first may have landed, or had no mention", async () => {
  for (const [reply, clicker] of [[500, USER], [new Error("socket hang up"), USER], [400, ""]]) {
    const sent = fake(reply);
    await postPageComment(PAGE, "Why.", clicker);
    assert.equal(sent.length, 1);
  }
});

await test("both posts failing still doesn't throw", async () => {
  const sent = fake(400, 400);
  await postPageComment(PAGE, "Why.", USER);
  assert.equal(sent.length, 2);
});

await test("whole workflow: a button press on a row with no Document type", async () => {
  const names = ["Agreement Name", "ID", "Document type", "Status", "Signatory", "Signer name", "Signer email",
    "Override email", "Consultant", "Parent agreement", "Counterparty", "eSignatures contract"];
  const payload = {
    data: {
      object: "page", id: PAGE,
      parent: { type: "data_source_id", data_source_id: "42491b07-11ac-8198-b685-000bf23f6e17" },
      properties: Object.fromEntries(names.map((n) => [n, {}])),
    },
    source: { type: "automation", user_id: USER },
  };
  const sent = fake(200);
  const out = await run({ step: async (_id, fn) => fn() }, payload);
  assert.equal(out.skipped, "missing-document-type");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].rich_text[0], mention);
  assert.match(sent[0].rich_text[1].text.content, /^ No draft was created: Document type is empty/);
});

// --- A finished draft ------------------------------------------------------
const CONTRACT = "1be95b54-e6be-4fe9-a388-420dd8205841";
const DRAFT = `https://esignatures.com/draft_contracts/${CONTRACT}/edit`;
const rt = (t) => [{ type: "text", text: { content: t }, plain_text: t }];
const rollup = (item) => ({ type: "rollup", rollup: { type: "array", array: [item] } });

/** Run a button press on a complete row; returns the output, calls in order, and comments. */
async function draftRun({ existing, commentStatus = 200 }) {
  const calls = [];
  const comments = [];
  globalThis.fakeFetch = async (url, init = {}) => {
    if (url.endsWith("/comments")) {
      calls.push("comment");
      comments.push(JSON.parse(init.body));
      return new Response("{}", { status: commentStatus });
    }
    if (url.includes("/markdown")) return Response.json({ markdown: "Contract text.", unknown_block_ids: [] });
    assert.equal(init.method, "PATCH");
    calls.push("patch");
    return Response.json({});
  };
  Object.assign(globalThis.fakeSdkRef, {
    runAction: async ({ actionKey }) => {
      calls.push(actionKey);
      return { data: [{ id: CONTRACT, status: "draft", data: { contract: { id: CONTRACT, status: "draft", signers: [{ id: "s1", signing_order: "1", name: "Ann", email: "ann@example.com", company_name: "Acme" }] } } }] };
    },
    listTableRecords: async () => ({ data: [] }),
    createTableRecords: async () => {
      calls.push("table");
      return { data: [{ id: "row1" }] };
    },
  });
  const payload = {
    data: {
      object: "page", id: PAGE,
      parent: { type: "data_source_id", data_source_id: "42491b07-11ac-8198-b685-000bf23f6e17" },
      properties: {
        "Agreement Name": { title: rt("SOW") },
        "ID": { unique_id: { number: 1, prefix: "AGR" } },
        "Document type": { select: { name: "Resolution" } },
        "Status": { status: { name: "Draft" } },
        "Signatory": { relation: [{ id: PAGE }] },
        "Signer name": rollup({ type: "title", title: rt("Ann") }),
        "Signer email": rollup({ type: "email", email: "ann@example.com" }),
        "Override email": { email: null },
        "Consultant": { people: [] },
        "Parent agreement": { relation: [] },
        "Counterparty": { rich_text: rt("Acme") },
        "eSignatures contract": { url: existing ? DRAFT : null },
      },
    },
    source: { type: "automation", user_id: USER },
  };
  const step = async (a, fn) => (typeof a === "object" ? a.run() : fn());
  return { out: await run({ step }, payload), calls, comments };
}

for (const [existing, word, mode] of [[false, "created", "created"], [true, "updated", "updated-draft"]]) {
  await test(`a draft ${word}: one linked comment, posted last`, async () => {
    const { out, calls, comments } = await draftRun({ existing });
    assert.equal(out.mode, mode);
    assert.equal(comments.length, 1);
    assert.deepEqual(calls.slice(-3), ["patch", "table", "comment"]);
    const [who, text, , link] = comments[0].rich_text;
    assert.deepEqual(who, mention);
    assert.match(text.text.content, new RegExp(`^ Draft ${word} in eSignatures`));
    assert.equal(link.text.link.url, out.contractUrl);
    assert.ok(out.contractUrl.includes(CONTRACT));
  });
}

await test("a rejected success comment doesn't fail the run", async () => {
  const { out, comments } = await draftRun({ existing: false, commentStatus: 400 });
  assert.equal(out.mode, "created");
  assert.equal(comments.length, 2);
  assert.ok(comments[1].rich_text.at(-1).text.link.url.includes(CONTRACT));
});

console.log(`${passed} passed`);
