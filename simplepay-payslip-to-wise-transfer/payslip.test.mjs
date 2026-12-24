// Offline tests: the pure helpers, and the whole workflow against a fake SDK.
// No Zapier or Wise calls, no credentials, invented figures. `npm test` (Node >= 23).
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(dir, "workflow.ts"), "utf8")
  .replace('import { defineDurable } from "@zapier/zapier-durable";', "const defineDurable = (name: string, fn: any) => ({ name, fn });")
  .replace('import { createZapierSdk } from "@zapier/zapier-sdk";', "const createZapierSdk = (): any => (globalThis as any).__sdk;");
if (src.includes('from "@zapier/')) throw new Error("unstubbed @zapier import left in source");
const tmp = join(dir, ".payslip-under-test.ts");
writeFileSync(tmp, src);
const fake = (globalThis.__sdk = {});
let t;
try {
  t = await import(pathToFileURL(tmp).href);
} finally {
  unlinkSync(tmp);
}

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

const item = {
  payslip_id: 111, payment_run_id: 222, date: "2026-12-30", special: false, nett_pay: 1234.56,
  employee_id: 333, employee_name: "Test Person", payment_method: "eft_manual",
};
const mapRow = { "SimplePay Employee ID": "333", Currency: "SGD", "Wise Recipient ID": "444", "Pay Out Currency": null };

/** Runs the workflow; returns its result or error, every Wise call, rows written and log lines. */
async function run(input, { ledger = [], map = [mapRow], wise = {} } = {}) {
  const calls = [], written = [], logs = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  fake.listTableRecords = async ({ table, filters }) => {
    const rows = table === "01M9KK2VJ9G65K9XFQYN2RWK2F" ? ledger : map;
    return { data: rows.filter((r) => r[filters[0].fieldKey] === filters[0].value).map((data) => ({ data })) };
  };
  fake.createTableRecords = async ({ records }) => { written.push(...records.map((r) => r.data)); };
  fake.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = new URL(url).pathname;
    calls.push({ method: init.method, path, body });
    if (init.method === "GET" && path.startsWith("/v1/transfers/")) return json(...(wise.prior ?? [404, {}]));
    if (path.startsWith("/v2/accounts/")) return json(...(wise.recipient ?? [200, { profileId: 80913588, currency: "SGD", active: true, ownedByCustomer: false }]));
    if (path.endsWith("/quotes")) return json(...(wise.quote ?? [200, { id: "q1", sourceCurrency: "SGD", targetCurrency: "SGD", targetAmount: body.targetAmount, targetAccount: body.targetAccount, payOut: "BANK_TRANSFER" }]));
    if (path === "/v1/transfers") return json(...(wise.transfer ?? [200, { id: 555, status: "incoming_payment_waiting" }]));
    throw new Error(`unexpected call ${path}`);
  };
  const realLog = console.log;
  console.log = (m) => logs.push(String(m));
  let result, error;
  try {
    result = await t.default.fn({ step: (_id, fn) => fn() }, input);
  } catch (e) {
    error = e.message;
  } finally {
    console.log = realLog;
  }
  // Privacy invariant, checked on every run: the net pay never leaves the calls to Wise.
  assert.ok(!/1,?234\.56/.test(JSON.stringify({ result, error, written, logs })), "amount leaked");
  return { result, error, calls, written, logs };
}
const created = (r) => r.calls.filter((c) => c.method === "POST" && c.path === "/v1/transfers");

await ok("empty pings skip", async () => {
  for (const p of [{}, null, "", { querystring: {} }, { name: "", querystring: {} }, '{"name":"","querystring":{}}', { data: {} }, { data: { id: "" } }]) {
    assert.equal((await run(p)).result.skipped, "empty-payload", JSON.stringify(p));
  }
});

await ok("content that isn't a payslip throws, never skips", async () => {
  for (const p of [{ foo: "bar" }, { querystring: { a: "1" } }, { flag: false }, { data: { id: "", x: [1] } }]) {
    assert.match((await run(p)).error, /missing or unreadable/);
  }
});

await ok("a missing net pay throws and is not read as zero", async () => {
  assert.match((await run({ ...item, nett_pay: null })).error, /nett_pay/);
});

await ok("a payslip becomes one unfunded transfer, in 3 Wise calls", async () => {
  const r = await run(item);
  assert.equal(r.result.wiseTransferId, "555");
  assert.equal(r.calls.length, 3);
  assert.deepEqual(r.calls[1].body, {
    sourceCurrency: "SGD", targetCurrency: "SGD", targetAmount: 1234.56, targetAccount: 444, payIn: "BALANCE", preferredPayIn: "BALANCE",
  });
  assert.deepEqual(r.calls[2].body, {
    targetAccount: 444, quoteUuid: "q1", customerTransactionId: "00000000-0111-4000-8000-000000000222", details: { reference: "Salary 2026-12-30" },
  });
  assert.equal(r.written[0]["Xero Invoice ID"], "simplepay:111");
  assert.ok(!("Amount" in r.written[0]));
});

await ok("skips that must cost nothing", async () => {
  for (const [patch, why] of [
    [{ date: "2026-11-30" }, "before-go-live"],
    [{ payment_method: "cash" }, "not-paid-by-transfer"],
    [{ payment_method: "cheque" }, "not-paid-by-transfer"],
    [{ nett_pay: 0 }, "nothing-to-pay"],
  ]) {
    const r = await run({ ...item, ...patch });
    assert.equal(r.result.skipped, why);
    assert.equal(r.calls.length, 0);
  }
});

const ledgerRow = (run) => ({ "Xero Invoice ID": "simplepay:111", "Bill Number": `SimplePay pay run ${run}`, "Wise Transfer ID": "500" });

await ok("the same payslip and pay run again is a free skip", async () => {
  const r = await run(item, { ledger: [ledgerRow(222)] });
  assert.equal(r.result.skipped, "already-prepared");
  assert.equal(r.calls.length, 0);
});

await ok("a recreated pay run never adds a second live transfer", async () => {
  const live = (targetValue, status = "incoming_payment_waiting") => [200, { targetCurrency: "SGD", targetValue, status }];
  const same = await run(item, { ledger: [ledgerRow(221)], wise: { prior: live(1234.56) } });
  assert.equal(same.result.skipped, "already-prepared");
  const changed = await run(item, { ledger: [ledgerRow(221)], wise: { prior: live(1000) } });
  assert.match(changed.error, /different amount/);
  const unreadable = await run(item, { ledger: [ledgerRow(221)] });
  assert.match(unreadable.error, /could not be read/);
  for (const r of [same, changed, unreadable]) assert.equal(created(r).length, 0);
  const cancelled = await run(item, { ledger: [ledgerRow(221)], wise: { prior: live(1000, "cancelled") } });
  assert.equal(created(cancelled).length, 1);
});

await ok("an unmapped or badly mapped employee throws before any Wise call", async () => {
  for (const map of [
    [],
    [mapRow, mapRow],
    [{ ...mapRow, "Wise Recipient ID": null }],
    [{ ...mapRow, Currency: "USD" }],
    [{ ...mapRow, "Pay Out Currency": "USD" }],
  ]) {
    const r = await run(item, { map });
    assert.match(r.error, /SimplePay Employee ID 333/);
    assert.equal(r.calls.length, 0);
  }
});

await ok("a wrong recipient throws before quoting", async () => {
  const good = { profileId: 80913588, currency: "SGD", active: true, ownedByCustomer: false };
  for (const patch of [{ currency: "USD" }, { active: false }, { ownedByCustomer: true }, { profileId: 1 }]) {
    const r = await run(item, { wise: { recipient: [200, { ...good, ...patch }] } });
    assert.ok(r.error);
    assert.equal(r.calls.length, 1);
  }
});

await ok("a Wise-to-Wise recipient is accepted only when the quote pays a Wise balance", async () => {
  const q = { id: "q1", sourceCurrency: "SGD", targetCurrency: "SGD", targetAmount: 1234.56 };
  const recipient = [401, {}];
  assert.equal((await run(item, { wise: { recipient, quote: [200, { ...q, payOut: "BALANCE" }] } })).result.outcome, "transfer-prepared");
  assert.match((await run(item, { wise: { recipient, quote: [200, { ...q, payOut: "BANK_TRANSFER" }] } })).error, /isn't a Wise account/);
});

await ok("a quote for another amount creates no transfer", async () => {
  const r = await run(item, { wise: { quote: [200, { id: "q1", sourceCurrency: "SGD", targetCurrency: "SGD", targetAmount: 1 }] } });
  assert.match(r.error, /different amount/);
  assert.equal(created(r).length, 0);
});

await ok("Wise's refusal is reported with figures masked", async () => {
  const r = await run(item, { wise: { transfer: [422, { errors: [{ code: "LIMIT", path: "amount", message: "1,234.56 is over the limit" }] }] } });
  assert.match(r.error, /422 LIMIT amount # is over the limit/);
});

await ok("a special payslip gets its own reference, within 18 characters", () => {
  assert.equal(t.transferReference({ special: true, date: "2026-12-30" }), "Payroll 2026-12-30");
  assert.ok(t.transferReference({ special: true, date: "2026-12-30" }).length <= 18);
});

await ok("customerTransactionId is a UUID, distinct per payslip and per pay run", () => {
  const id = (payslipId, payRunId) => t.customerTransactionId({ payslipId, payRunId });
  assert.match(id("123456789012", "210987654321"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set([id("1", "2"), id("2", "1"), id("1", "3"), id("12", "2")]).size, 4);
});

console.log(`${n} passed`);
