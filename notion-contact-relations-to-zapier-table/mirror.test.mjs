// Offline assertions over the real logic in workflow.ts — no Zapier calls, no
// credentials. Run with `npm test` from this directory.
//
// workflow.ts can't be imported directly (createZapierSdk() and defineDurable()
// run at module load), so this harness stubs those two imports, strips the
// types with the local tsc, and imports the emitted JS. The sdk stub is an
// in-memory Table, so the whole run body is driven end to end.
import { readFileSync, writeFileSync, unlinkSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

const dir = dirname(fileURLToPath(import.meta.url));
let src = readFileSync(join(dir, "workflow.ts"), "utf8")
  .replace(
    'import { defineDurable } from "@zapier/zapier-durable";',
    "const defineDurable = (def: any) => def;",
  )
  .replace(
    'import { createZapierSdk } from "@zapier/zapier-sdk";',
    "const createZapierSdk = () => (globalThis as any).__sdkStub;",
  );
if (src.includes("@zapier/")) throw new Error("unstubbed @zapier import left in source");

const tmpTs = join(dir, ".mirror-under-test.ts");
const outDir = join(dir, ".mirror-under-test-out");
writeFileSync(tmpTs, src);

let rows = [];
let nextId = 1;
let notionPage = null;
let fetches = 0;
const sdkStub = {
  async listTableRecords({ filters }) {
    const v = filters?.[0]?.value;
    return { data: rows.filter((r) => r.data["Contact Page ID"] === v).map((r) => ({ ...r })) };
  },
  async createTableRecords({ records }) {
    for (const r of records) rows.push({ id: String(nextId++).padStart(4, "0"), data: { ...r.data } });
  },
  async updateTableRecords({ records }) {
    for (const r of records) Object.assign(rows.find((x) => x.id === r.id).data, r.data);
  },
  async deleteTableRecords({ records }) {
    rows = rows.filter((r) => !records.includes(r.id));
  },
  async fetch() {
    fetches++;
    return { ok: true, json: async () => notionPage };
  },
};
globalThis.__sdkStub = sdkStub;

let mod;
try {
  execFileSync(
    "npx",
    ["tsc", tmpTs, "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler",
     "--skipLibCheck", "--noCheck", "--outDir", outDir],
    { cwd: dir, stdio: "inherit" },
  );
  mod = await import(pathToFileURL(join(outDir, ".mirror-under-test.js")));
} finally {
  unlinkSync(tmpTs);
  rmSync(outDir, { recursive: true, force: true });
}
const { relationIds, decide, isEmptyPing } = mod;
const workflow = mod.default;
const ctx = { step: async (_n, fn) => fn(), wait: async () => {} };
const run = (input) => workflow.run(ctx, input);

let failures = 0;
let count = 0;
function check(name, actual, expected) {
  count++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`ok ${count} - ${name}`);
  else {
    failures++;
    console.log(`not ok ${count} - ${name}\n  expected ${e}\n  actual   ${a}`);
  }
}

const C = "43391b07-11ac-81a7-93d2-ef842a743cc9";
const CO = "40e91b07-11ac-8119-9b8b-e18b2385c800";
const D = "21c91b07-11ac-8000-8000-000000000001";
// The shape a native Contacts trigger item has (seen on a live run 2026-12-16).
const item = (company, deals, changed) => ({
  id: C,
  object: "page",
  last_edited_time: "2026-12-11T02:04:00.000Z",
  properties: { "Related Company": company, Deals: deals, Name: "Daniela Arenas" },
  ...(changed ? { changed_properties: [{ id: "hESV", name: "Related Company" }] } : {}),
});

// relationIds
check("flattened ids", relationIds([CO.replace(/-/g, "")]), [CO]);
check("REST relation", relationIds({ type: "relation", relation: [{ id: CO }] }), [CO]);
check("empty", relationIds([]), []);
check("null", relationIds(null), []);
check("garbage", relationIds("Howatson"), null);
check("non-uuid in array", relationIds(["x"]), null);

// decide
check("new item never overwrites", decide(false, true), "skip-new");
check("update differs", decide(false, false), "write");
check("update same", decide(true, false), "unchanged");

// pings
check("ping {}", isEmptyPing({}), true);
check("ping name/querystring", isEmptyPing('{"name":"","querystring":{}}'), true);
check("content", isEmptyPing({ id: C }), false);

// run: new item creates the row, free
let out = await run(item([], [], false));
check("new item creates", [out.outcome, out.paidFetches, rows.length], ["created", 0, 1]);
check("row empty", [rows[0].data["Company Page IDs"], rows[0].data["Deal Page IDs"]], ["", ""]);

// run: Company-side edit (same last_edited_time) still lands
out = await run(item([CO], [], true));
check("reverse-side edit writes", [out.outcome, out.paidFetches], ["updated", 0]);
check("row has company", rows[0].data["Company Page IDs"], CO);

// run: a late new-item event doesn't undo it
out = await run(item([], [], false));
check("late new item skipped", [out.outcome, rows[0].data["Company Page IDs"]], ["skip-new", CO]);

// run: deals, sorted and de-duplicated
const D2 = "11c91b07-11ac-8000-8000-000000000002";
out = await run(item([CO], [D, D2, D], true));
check("deals sorted", rows[0].data["Deal Page IDs"], `${D2},${D}`);
out = await run(item([CO], [D2, D], true));
check("same set unchanged", out.outcome, "unchanged");

// run: removal from the Company side
out = await run(item([], [D2, D], true));
check("removal written", [out.outcome, rows[0].data["Company Page IDs"]], ["updated", ""]);

// run: duplicate rows from a race are collapsed to the earliest
rows.push({ id: "9999", data: { ...rows[0].data } });
out = await run(item([CO], [], true));
check("dedupe", [rows.length, rows[0].id], [1, "0001"]);

// run: unusable item falls back to one Notion read
notionPage = {
  id: C,
  last_edited_time: "2026-12-16T05:00:00.000Z",
  properties: {
    "Related Company": { type: "relation", relation: [{ id: CO }] },
    Deals: { type: "relation", relation: [] },
  },
};
out = await run({ id: C, object: "page", changed_properties: [], properties: { Name: "x" } });
check("fallback read", [out.paidFetches, out.source.startsWith("notion"), rows[0].data["Deal Page IDs"]], [1, true, ""]);

// run: no page id throws (an event we failed to understand)
let threw = false;
try {
  await run({ foo: "bar" });
} catch {
  threw = true;
}
check("unrecognized payload throws", threw, true);
check("empty ping skips", await run({ querystring: {} }), { skipped: "empty-payload" });

console.log(`\n${count - failures}/${count} passed`);
if (failures) process.exit(1);
