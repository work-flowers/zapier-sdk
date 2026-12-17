// Offline assertions over the pure helpers in workflow.ts: no Zapier calls,
// no credentials. `npm test` (Node >= 23 strips TypeScript types natively).
// workflow.ts can't be imported as-is (createZapierSdk() and defineDurable()
// run at module load), so the two imports are stubbed in a temporary copy.
// Fixtures are made up: this repo is public.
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
const tmp = join(dir, ".parse-under-test.ts");
writeFileSync(tmp, src);
let t;
try {
  t = await import(pathToFileURL(tmp).href);
} finally {
  unlinkSync(tmp);
}

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };
const fx = (f) => JSON.parse(readFileSync(join(dir, "fixtures", f), "utf8"));
const bank = fx("bank-transaction.json");
const bill = fx("bill.json");

// --- empty pings skip; content does not ---
for (const ping of [{}, null, "", { querystring: {} }, { name: "", querystring: {} }, '{"name":"","querystring":{}}', { data: {} }, { data: { id: "" } }]) {
  ok(`ping ${JSON.stringify(ping)}`, () => assert.equal(t.isEmptyPing(ping), true));
}
for (const content of [{ foo: "bar" }, { querystring: { a: "1" } }, { flag: false }, { data: { id: "", x: [1] } }]) {
  ok(`content ${JSON.stringify(content)}`, () => assert.equal(t.isEmptyPing(content), false));
}
ok("unrelated object is an error, not a skip", () => assert.ok("error" in t.parsePayment({ foo: "bar" })));
ok("unrelated object is not a Notion item", () => assert.equal(t.notionItem({ foo: "bar" }), null));

// --- dates ---
ok("toIsoDate /Date()/", () => assert.equal(t.toIsoDate("/Date(1797724800000+0000)/"), "2026-12-20"));
ok("toIsoDate ISO", () => assert.equal(t.toIsoDate("2026-12-31T08:22:57.197"), "2026-12-31"));
ok("civil round trip", () => {
  for (const [y, m, d] of [[2024, 2, 29], [2026, 12, 31], [2027, 1, 1], [2000, 3, 1]]) {
    assert.deepEqual(t.civilFromDays(t.daysFromCivil(y, m, d)), { y, m, d });
  }
});
ok("parseReleaseDay", () => {
  assert.equal(t.parseReleaseDay("month-end"), "month-end");
  assert.equal(t.parseReleaseDay("Month-end"), "month-end");
  assert.equal(t.parseReleaseDay("payment-day"), "same-day");
  assert.equal(t.parseReleaseDay("Same day each month"), "same-day");
  assert.equal(t.parseReleaseDay(""), null);
});

// --- schedule ---
ok("Bullet-shaped split: 11 x 20.81 + 20.75", () => {
  const s = t.buildSchedule(249.66, 12, "2026-12-16", "same-day");
  assert.equal(s.length, 12);
  assert.deepEqual(s.slice(0, 11).map((r) => r.amount), Array(11).fill(20.81));
  assert.equal(s[11].amount, 20.75);
  assert.equal(s[0].date, "2026-12-16");
  assert.equal(s[11].date, "2027-11-16");
  assert.equal(Math.round(s.reduce((a, r) => a + r.amount, 0) * 100), 24966);
});
ok("month-end schedule lands on each last day", () => {
  const s = t.buildSchedule(120, 12, t.firstReleaseFor("2026-12-20", "month-end"), "month-end");
  assert.deepEqual(s.map((r) => r.date).slice(0, 3), ["2026-12-31", "2027-01-31", "2027-02-28"]);
  assert.equal(s[11].date, "2027-11-30");
  assert.ok(s.every((r) => r.amount === 10));
});
ok("same-day clamps to short months", () => {
  const s = t.buildSchedule(12, 3, "2027-01-31", "same-day");
  assert.deepEqual(s.map((r) => r.date), ["2027-01-31", "2027-02-28", "2027-03-31"]);
});
ok("36-month schedule sums exactly", () => {
  const s = t.buildSchedule(1000, 36, "2026-12-31", "month-end");
  assert.equal(s.length, 36);
  assert.equal(Math.round(s.reduce((a, r) => a + r.amount, 0) * 100), 100000);
});
ok("bad schedules throw", () => {
  assert.throws(() => t.buildSchedule(0, 12, "2026-12-31", "month-end"));
  assert.throws(() => t.buildSchedule(100, 0, "2026-12-31", "month-end"));
  assert.throws(() => t.buildSchedule(100, 1.5, "2026-12-31", "month-end"));
  assert.throws(() => t.buildSchedule(0.05, 12, "2026-12-31", "month-end"));
});
ok("journals balance and debit the expense", () => {
  const s = t.buildSchedule(120, 12, "2026-12-31", "month-end");
  const j = t.buildJournals(s, { vendor: "Example Hosting", account: "550", sourceRef: "Spend Money 2026-12-20", url: "https://go.xero.com/x" });
  assert.equal(j.length, 12);
  for (const x of j) {
    assert.equal(x.Status, "POSTED");
    assert.equal(x.LineAmountTypes, "NoTax");
    const [dr, cr] = x.JournalLines;
    assert.equal(dr.AccountCode, "550");
    assert.equal(cr.AccountCode, "620");
    assert.equal(dr.LineAmount + cr.LineAmount, 0);
    assert.ok(dr.LineAmount > 0);
  }
  assert.match(j[0].Narration, /Example Hosting prepayment release - Dec 2026 \(1\/12\)/);
});
ok("idempotency key and body", () => {
  const r = t.journalsRequest([{ a: 1 }], "prepay-abc");
  assert.equal(r.method, "POST");
  assert.equal(r.headers["Idempotency-Key"], "prepay-abc");
  assert.equal(typeof r.body, "string");
  assert.deepEqual(JSON.parse(r.body), { ManualJournals: [{ a: 1 }] });
});

// --- payments ---
ok("bank transaction parses", () => {
  const p = t.parsePayment(bank).payment;
  assert.equal(p.sourceType, "Bank transaction");
  assert.equal(p.date, "2026-12-20");
  assert.equal(p.updated, "2026-12-20");
  assert.equal(p.amount, 120);
  assert.equal(p.amountSgd, 120);
  assert.match(p.url, /bankTransactionID=00000000-0000-4000-8000-000000000001$/);
});
ok("inclusive tax is taken off", () => {
  const p = t.parsePayment({ ...bank, LineItems: [{ AccountCode: "620", LineAmount: 109, TaxAmount: 9 }] }).payment;
  assert.equal(p.amount, 100);
});
ok("bill in USD converts at the rate", () => {
  const p = t.parsePayment(bill).payment;
  assert.equal(p.sourceType, "Bill");
  assert.equal(p.currency, "USD");
  assert.equal(p.amount, 300);
  assert.equal(p.amountSgd, 400);
  assert.equal(p.reference, "INV-0001");
});
ok("no 620 line skips", () => assert.ok("skip" in t.parsePayment({ ...bank, LineItems: [{ AccountCode: "510", LineAmount: 5 }] })));
ok("transfers skip", () => assert.ok("skip" in t.parsePayment({ ...bank, Type: "SPEND-TRANSFER" })));
ok("RECEIVE skips", () => assert.ok("skip" in t.parsePayment({ ...bank, Type: "RECEIVE" })));
ok("deleted skips", () => assert.ok("skip" in t.parsePayment({ ...bank, Status: "DELETED" })));
ok("sales invoice skips", () => assert.ok("skip" in t.parsePayment({ ...bill, Type: "ACCREC" })));
ok("unreadable 620 amount is an error", () => assert.ok("error" in t.parsePayment({ ...bank, LineItems: [{ AccountCode: "620", LineAmount: "" }] })));

// --- vendor map ---
const rows = [
  { Match: "example hosting", Vendor: "Example Hosting", "Expense Account": "550", Months: 12, "Release Day": "month-end", "Typical Amount SGD": 118 },
  { Match: "example", Vendor: "Example Co", "Expense Account": "510", Months: 12, "Release Day": "payment-day" },
  { Match: "newsletter", Vendor: "Newsletter", "Expense Account": "485", Months: 12, "Release Day": "month-end" },
].map(t.mapRowFromTable);
ok("longest match wins over a substring of it", () => {
  const m = t.matchVendor(rows, "Example Hosting", []);
  assert.equal(m.row.vendor, "Example Hosting");
});
ok("descriptions match (expense claims)", () => {
  const m = t.matchVendor(rows.slice(2), "Dennis Chiuten", ["Some newsletter renewal"]);
  assert.equal(m.row.vendor, "Newsletter");
});
ok("two unrelated matches are ambiguous", () => {
  const m = t.matchVendor(rows, "Dennis Chiuten", ["Example newsletter"]);
  assert.ok("ambiguous" in m);
});
ok("no match", () => assert.ok("none" in t.matchVendor(rows, "Someone Else", ["thing"])));
ok("known SGD vendor near typical: no review", () => {
  const p = t.parsePayment(bank).payment;
  assert.deepEqual(t.reviewReasons(p, rows[0]), []);
});
ok("amount far from typical goes to review", () => {
  const p = t.parsePayment({ ...bank, LineItems: [{ AccountCode: "620", LineAmount: 240 }] }).payment;
  assert.equal(t.reviewReasons(p, rows[0]).length, 1);
});
ok("unmapped and non-SGD both listed", () => {
  const p = t.parsePayment(bill).payment;
  assert.equal(t.reviewReasons(p, null).length, 2);
});

// --- Notion approval path ---
ok("trigger item for the schedules data source", () => {
  assert.deepEqual(t.notionItem(fx("notion-item.json")), { pageId: "00000000-0000-4000-8000-0000000000a1", status: "Approved" });
  assert.equal(t.notionItem({ ...fx("notion-item.json"), parent: { data_source_id: "other" } }), null);
});
ok("review page parses and is postable", () => {
  const r = t.parseReviewPage(fx("notion-page.json"));
  assert.equal(r.status, "Approved");
  assert.equal(r.account, "475");
  assert.equal(r.matchText, "example newsletter");
  assert.equal(r.releaseDay, "month-end");
  assert.deepEqual(t.approvalProblems(r), []);
});
ok("incomplete approved row lists every problem", () => {
  const page = fx("notion-page.json");
  page.properties["Expense account"].rich_text = [];
  page.properties["Months"].number = null;
  page.properties["Match text"].rich_text = [];
  assert.equal(t.approvalProblems(t.parseReviewPage(page)).length, 3);
});
ok("620 as the expense account is refused", () => {
  const page = fx("notion-page.json");
  page.properties["Expense account"].rich_text = [{ plain_text: "620" }];
  assert.equal(t.approvalProblems(t.parseReviewPage(page)).length, 1);
});
ok("schedule summary", () => {
  assert.equal(t.scheduleSummary(t.buildSchedule(249.66, 12, "2026-12-16", "same-day")), "12 × 20.81 (last 20.75), Dec 2026 – Nov 2027 on the 16th");
});

console.log(`\n${n} passed`);
