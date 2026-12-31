// Offline tests: the poll filters in zap.json (needs jq), the pure helpers, and
// the whole workflow against a fake SDK. Invented figures. `npm test` (Node >= 22.18).
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(dir, "workflow.ts"), "utf8")
  .replace('import { defineDurable } from "@zapier/zapier-durable";', "const defineDurable = (name: string, fn: any) => ({ name, fn });")
  .replace('import { createZapierSdk } from "@zapier/zapier-sdk";', "const createZapierSdk = (): any => (globalThis as any).__sdk;");
if (src.includes('from "@zapier/')) throw new Error("unstubbed @zapier import left in source");
const tmp = join(dir, ".entries-under-test.ts");
writeFileSync(tmp, src);
const fake = (globalThis.__sdk = {});
let t;
try {
  t = await import(pathToFileURL(tmp).href);
} finally {
  unlinkSync(tmp);
}
const zap = JSON.parse(readFileSync(join(dir, "zap.json"), "utf8"));

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

const C = t.CUTOVER_MS, DAY = 86400000;
const reward = { kind: "reward", key: "rwd_1", amount: 1200, currency: "USD", reward_status: "paid", payment_date: C + 13 * DAY, program_key: "co_F3ykHPjXYLjrOd", program_name: "Notion" };
const payout = { kind: "payout", key: "pay_1", amount: 3500, currency: "USD", status: "new", sent_at: C + 20 * DAY, failed: false };
const batchOf = (id, amounts, at) => amounts.map((amount) => ({ amount, payment_date: at, payout_id: id }));

async function run(input, { ledger = [], pages = [[]], tableFails = false } = {}) {
  const xero = [], written = [], waits = [];
  let reads = 0;
  fake.listTableRecords = async ({ filters }) => ({
    data: ledger.filter((r) => r[filters[0].fieldKey] === filters[0].value).map((data) => ({ data })),
  });
  fake.createTableRecords = async ({ records }) => {
    if (tableFails) throw new Error("table down");
    written.push(...records.map((r) => r.data));
  };
  fake.fetch = async () => new Response(JSON.stringify({ data: { items: pages[Math.min(reads++, pages.length - 1)] } }));
  fake.runAction = async ({ inputs }) => {
    xero.push({ headers: inputs.headers, tx: JSON.parse(inputs.body).BankTransactions[0] });
    return { data: [{ response: { body: { BankTransactions: [{ BankTransactionID: "bt-1" }] } } }] };
  };
  const ids = new Set();
  const step = (id, fn) => { assert(!ids.has(id), `duplicate step ${id}`); ids.add(id); return fn(); };
  const realLog = console.log;
  console.log = () => {};
  let result, error;
  try {
    result = await t.default.fn({ step, wait: async (_id, s) => waits.push(s) }, input);
  } catch (e) {
    error = e.message;
  } finally {
    console.log = realLog;
  }
  return { result, error, xero, written, waits, reads };
}

const jq = (name, items) => {
  const p = zap.deployments.find((d) => d.name === name).trigger.params;
  const out = JSON.parse(execFileSync("jq", ["-c", p.response_filter], { input: JSON.stringify({ data: { items } }) }));
  return out.map((item) => ({ item, dedupe: JSON.parse(execFileSync("jq", ["-c", p.dedupe_key], { input: JSON.stringify(item) })) }));
};

await ok("pings skip, unreadable content throws", async () => {
  for (const p of [{}, null, "", { querystring: {} }, { name: "", querystring: {} }, '{"name":"","querystring":{}}', { data: { id: "" } }]) {
    assert.equal((await run(p)).result?.skipped, "empty-payload", JSON.stringify(p));
  }
  for (const p of [{ foo: "bar" }, { flag: false }, { querystring: { a: "1" } }, { data: { id: "", x: [1] } }]) {
    assert.match((await run(p)).error, /could not be read/);
  }
});

await ok("rewards filter: paid, non-zero, after cutover, no customer details", () => {
  const raw = { key: "a", amount: 1200, currency: "USD", reward_status: "paid", payment_date: C, company: { key: "co_x", name: "X" }, customer: { email: "x@example.com" } };
  const got = jq("rewards", [raw, { ...raw, key: "b", amount: 0 }, { ...raw, key: "c", reward_status: "pending" }, { ...raw, key: "d", payment_date: C - 1 }, { ...raw, key: "e", payment_date: null }]);
  assert.deepEqual(got, [{ item: { kind: "reward", key: "a", amount: 1200, currency: "USD", reward_status: "paid", payment_date: C, program_key: "co_x", program_name: "X" }, dedupe: "a" }]);
});

await ok("payouts filter: sent only, never bank details, fires again on failure", () => {
  const raw = { key: "p", amount: 3500, currency: "USD", status: "new", sent_at: C, provider: { meta: { account: "secret" } } };
  const got = jq("payouts", [raw, { ...raw, status: "failed" }, { ...raw, status: null }, { ...raw, sent_at: null }, { ...raw, amount: 0 }, { ...raw, sent_at: C - 1 }]);
  assert.deepEqual(got.map((g) => g.dedupe), ["p_false", "p_true", "p_false"]);
  assert(!JSON.stringify(got).includes("secret"));
});

await ok("a reward is booked as income, once", async () => {
  const r = await run(JSON.stringify(reward));
  assert.equal(r.xero.length, 1);
  const { tx, headers } = r.xero[0];
  assert.equal(tx.Type, "RECEIVE");
  assert.equal(tx.Date, "2027-01-14");
  assert.equal(tx.IsReconciled, false);
  assert.deepEqual([tx.LineItems[0].UnitAmount, tx.LineItems[0].AccountCode, tx.LineItems[0].TaxType], [12, "460", "NONE"]);
  assert.equal(headers["Idempotency-Key"], "partnerstack-rwd_1");
  assert.equal(r.written[0]["PartnerStack Key"], "rwd_1");
  const again = await run(reward, { ledger: r.written });
  assert.equal(again.result.skipped, "already-recorded");
  assert.equal(again.xero.length, 0);
});

await ok("nothing before the cutover is ever booked", async () => {
  const r = await run({ ...reward, payment_date: C - 1 });
  assert.equal(r.result.skipped, "before-cutover");
  assert.equal(r.xero.length, 0);
});

await ok("Setup Sessions, unknown programs, bad amounts and currencies throw and book nothing", async () => {
  for (const [change, re] of [
    [{ program_key: "co_nGPWJluChgP4Ty" }, /on an invoice/],
    [{ program_key: "co_new", program_name: "New" }, /no Xero contact/],
    [{ amount: -100 }, /positive/],
    [{ amount: null }, /positive/],
    [{ currency: "EUR" }, /not USD/],
    [{ reward_status: "pending" }, /not paid/],
  ]) {
    const r = await run({ ...reward, ...change });
    assert.match(r.error, re);
    assert.equal(r.xero.length + r.written.length, 0);
  }
});

await ok("a withdrawal books only its fee", async () => {
  const r = await run(payout, { pages: [batchOf(7, [1200, 1200, 1200, 0], C + 13 * DAY)] });
  const { tx } = r.xero[0];
  assert.equal(tx.Type, "SPEND");
  assert.deepEqual([tx.LineItems[0].UnitAmount, tx.LineItems[0].AccountCode, tx.LineItems[0].TaxType], [1, "404", "OPINPUT"]);
  assert.equal(r.written[0]["Payout Batch"], "7");
});

await ok("no fee: no Xero entry, but the batch is remembered", async () => {
  const r = await run(payout, { pages: [batchOf(7, [3500], C + DAY)] });
  assert.equal(r.xero.length, 0);
  assert.equal(r.written[0]["Payout Batch"], "7");
});

await ok("waits for the batch number, then gives up loudly", async () => {
  const late = await run(payout, { pages: [[], batchOf(7, [3600], C + DAY)] });
  assert.equal(late.waits.length, 1);
  assert.equal(late.xero.length, 1);
  const never = await run(payout);
  assert.equal(never.reads, 5);
  assert.match(never.error, /by hand/);
  assert.equal(never.xero.length, 0);
});

await ok("batch matching: used, later, older-than-cutover and ambiguous batches", () => {
  const p = { cents: 3500, atMs: C + 20 * DAY };
  const a = batchOf(1, [3600], C + DAY), b = batchOf(2, [3600], C + 2 * DAY);
  assert.equal(t.findBatch([...b, ...a], p, []).batch, "1");
  assert.equal(t.findBatch([...a, ...b], p, ["1"]).batch, "2");
  assert("none" in t.findBatch(batchOf(3, [3600], C + 21 * DAY), p, []));
  assert("none" in t.findBatch(batchOf(3, [3600], C - DAY), p, []));
  assert("none" in t.findBatch(batchOf(3, [4100], C + DAY), p, []));
  assert("none" in t.findBatch(batchOf(3, [3400], C + DAY), p, []));
  assert("ambiguous" in t.findBatch([...a, ...batchOf(4, [3700], C + DAY)], p, []));
});

await ok("a failed withdrawal throws; a Table error does not", async () => {
  assert.match((await run({ ...payout, failed: true })).error, /since failed/);
  const r = await run(reward, { tableFails: true });
  assert.equal(r.result.outcome, "income-recorded");
});

await ok("dates are Singapore dates", () => {
  assert.equal(t.orgDateFromEpochMs(C), "2027-01-01");
  assert.equal(t.orgDateFromEpochMs(C - 1), "2026-12-31");
});

console.log(`${n} tests passed`);
