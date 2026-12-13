// Offline assertions over the pure helpers in workflow.ts: no Zapier or Wise
// calls. `npm test` (Node >= 23, or 22 with type stripping). The two @zapier
// imports run at module load, so they are stubbed in a temporary copy.
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(dir, "workflow.ts"), "utf8")
  .replace(
    'import { defineDurable } from "@zapier/zapier-durable";',
    "const defineDurable = (name: string, fn: unknown) => ({ name, fn });",
  )
  .replace('import { createZapierSdk } from "@zapier/zapier-sdk";', "const createZapierSdk = (): any => ({});");
if (src.includes("@zapier/")) throw new Error("unstubbed @zapier import left in source");
const tmp = join(dir, ".recipient-under-test.ts");
writeFileSync(tmp, src);
let t;
try {
  t = await import(pathToFileURL(tmp).href);
} finally {
  unlinkSync(tmp);
}

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

// The trimmed item the trigger's response filter produces.
const item = {
  id: 1690000001, profileId: 80913588, name: "ACME PTE. LTD.", currency: "SGD", country: "SG",
  type: "SingaporeLocal", active: true, ownedByCustomer: false, summary: "SGD account ending in 0001",
};

ok("empty pings skip", () => {
  for (const p of [{}, null, "", { querystring: {} }, { name: "", querystring: {} }, '{"name":"","querystring":{}}', { data: {} }, { data: { id: "" } }]) {
    assert.equal(t.isEmptyPing(p), true, JSON.stringify(p));
  }
});
ok("content is not a ping", () => {
  for (const p of [{ foo: "bar" }, { querystring: { a: "1" } }, { flag: false }, { data: { id: "", x: [1] } }, item]) {
    assert.equal(t.isEmptyPing(p), false, JSON.stringify(p));
  }
});
ok("trimmed item parses", () => {
  const r = t.parseRecipient(item);
  assert.deepEqual(r, { recipient: { id: "1690000001", name: "ACME PTE. LTD.", currency: "SGD", country: "SG", type: "SingaporeLocal", summary: "SGD account ending in 0001" } });
});
ok("raw Wise shape parses", () => {
  const r = t.parseRecipient({ ...item, name: { fullName: "VANTA INC." }, summary: undefined, longAccountSummary: "USD account ending in 3986", currency: "usd" });
  assert.equal(r.recipient.name, "VANTA INC.");
  assert.equal(r.recipient.currency, "USD");
  assert.equal(r.recipient.summary, "USD account ending in 3986");
});
ok("JSON-string payload parses", () => {
  assert.equal(t.parseRecipient(t.normalizeInput(JSON.stringify(item))).recipient.id, "1690000001");
});
ok("old recipients skip (first-poll guard)", () => {
  assert.ok("skip" in t.parseRecipient({ ...item, id: 1676972980 }));
  assert.ok("skip" in t.parseRecipient({ ...item, id: 1662055051 }));
});
ok("own, inactive and foreign-profile recipients skip", () => {
  assert.ok("skip" in t.parseRecipient({ ...item, ownedByCustomer: true }));
  assert.ok("skip" in t.parseRecipient({ ...item, active: false }));
  assert.ok("skip" in t.parseRecipient({ ...item, profileId: 123 }));
});
ok("non-recipient payloads throw", () => {
  assert.ok("error" in t.parseRecipient({ foo: "bar" }));
  assert.ok("error" in t.parseRecipient({ ...item, id: "abc" }));
  assert.ok("error" in t.parseRecipient({ ...item, currency: "" }));
});
ok("notes say what to fill in", () => {
  const notes = t.rowNotes(t.parseRecipient(item).recipient, "2026-12-13");
  assert.match(notes, /logged 2026-12-13 \(SingaporeLocal, SG, SGD account ending in 0001\)/);
  assert.match(notes, /Fill in Xero Contact ID/);
  assert.match(notes, /Pay Out Currency to SGD/);
});
ok("calendar date from epoch ms", () => {
  assert.equal(t.isoDateFromEpochMs(Date.UTC(2026, 11, 13, 5)), "2026-12-13");
  assert.equal(t.isoDateFromEpochMs(Date.UTC(2024, 1, 29)), "2024-02-29");
  assert.equal(t.isoDateFromEpochMs(0), "1970-01-01");
});
console.log(`${n} tests passed`);
