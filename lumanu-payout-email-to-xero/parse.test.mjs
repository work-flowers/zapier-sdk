// Offline assertions over the pure helpers in workflow.ts — no Zapier calls,
// no credentials. `npm test` (Node >= 23 strips TypeScript types natively).
// workflow.ts can't be imported as-is (createZapierSdk() and defineDurable()
// run at module load), so the two imports are stubbed in a temporary copy.
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const dir = dirname(fileURLToPath(import.meta.url));
let src = readFileSync(join(dir, "workflow.ts"), "utf8")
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
const fixture = JSON.parse(readFileSync(join(dir, "fixtures", "payout-email.json"), "utf8"));

// --- empty pings skip; content does not ---
for (const ping of [{}, null, "", { querystring: {} }, { name: "", querystring: {} }, '{"name":"","querystring":{}}', { data: {} }, { data: { id: "" } }]) {
  ok(`ping ${JSON.stringify(ping)}`, () => assert.equal(t.isEmptyPing(ping), true));
}
for (const content of [{ foo: "bar" }, { querystring: { a: "1" } }, { flag: false }, { data: { id: "", x: [1] } }]) {
  ok(`content ${JSON.stringify(content)}`, () => assert.equal(t.isEmptyPing(content), false));
}
ok("unrelated object is an error, not a skip", () => assert.ok("error" in t.parsePayoutEmail({ foo: "bar" })));

// --- the real Nov 2026 email ---
ok("real payout email parses", () => {
  const r = t.parsePayoutEmail(fixture);
  assert.deepEqual(r, {
    payout: {
      payer: "Notion - Setup Sessions",
      amount: 1234.5,
      description: "Lumanu Payout: Company Flow Pte. Ltd. (Nov 1 - 30 2026)",
      lumanuInvoice: "100001",
      date: "2026-12-11",
      messageId: "1a2637a1bd4757b1",
    },
  });
});
ok("double-encoded payload parses", () => assert.ok("payout" in t.parsePayoutEmail(t.normalizeInput(JSON.stringify(JSON.stringify(fixture))))));
ok("RFC 2822 date with from as a string", () => {
  const r = t.parsePayoutEmail({ ...fixture, from: "Lumanu Payments <payments@lumanu.com>", date: "Thu, 11 Dec 2026 17:30:00 +0000" });
  assert.equal(r.payout.date, "2026-12-12"); // 01:30 SGT next day
});
ok("other Lumanu mail skips", () => assert.ok("skip" in t.parsePayoutEmail({ ...fixture, subject: "A new device signed into your Lumanu account" })));
ok("non-Lumanu sender skips", () => assert.ok("skip" in t.parsePayoutEmail({ ...fixture, from: { email: "phish@lumanu.com.evil.io" } })));
ok("amount mismatch throws", () => assert.match(t.parsePayoutEmail({ ...fixture, body_plain: fixture.body_plain.replace("Total\n$1,234.50", "Total\n$70.00") }).error, /Total says 70/));
ok("status not Paid throws", () => assert.match(t.parsePayoutEmail({ ...fixture, body_plain: fixture.body_plain.replace("Status\nPaid", "Status\nPending") }).error, /Pending/));
ok("other payee throws", () => assert.match(t.parsePayoutEmail({ ...fixture, body_plain: fixture.body_plain.replace("Payment to\nCompany Flow Pte. Ltd.", "Payment to\nSomeone Else") }).error, /Someone Else/));
ok("missing invoice number throws", () => assert.match(t.parsePayoutEmail({ ...fixture, body_plain: fixture.body_plain.replace("Invoice Number\n100001", "") }).error, /Invoice Number/));
ok("thousands separator", () => assert.equal(t.parseUsd("$1,234.50"), 1234.5));

// --- dates ---
ok("ISO Z -> SGT date", () => assert.equal(t.orgDateFromEmailDate("2026-12-31T16:00:00Z"), "2027-01-01"));
ok("ISO with offset", () => assert.equal(t.orgDateFromEmailDate("2026-12-11T23:30:00-08:00"), "2026-12-12"));
ok("period end same month", () => assert.equal(t.periodEnd("Lumanu Payout: Company Flow Pte. Ltd. (Nov 1 - 30 2026)"), "2026-11-30"));
ok("period end across months", () => assert.equal(t.periodEnd("Payout (Nov 28 - Dec 3 2026)"), "2026-12-03"));
ok("xero /Date/ literal", () => assert.equal(t.xeroDate("/Date(1793404800000+0000)/"), "2026-10-31"));

// --- invoice matching ---
const payout = t.parsePayoutEmail(fixture).payout;
const inv = (n, due, date, extra = {}) => ({ InvoiceID: n, InvoiceNumber: n, Type: "ACCREC", Status: "AUTHORISED", CurrencyCode: "USD", AmountDue: due, DateString: date, ...extra });
ok("one exact match is paid", () => assert.equal(t.pickInvoice([inv("INV-1", 1234.5, "2026-11-30T00:00:00"), inv("INV-2", 650, "2026-10-31")], payout).invoice.InvoiceNumber, "INV-1"));
ok("no match -> wait (not ambiguous)", () => assert.equal(t.pickInvoice([inv("INV-2", 650, "2026-10-31")], payout).invoice, null));
ok("draft or SGD invoice not paid", () => assert.equal(t.pickInvoice([inv("A", 1234.5, "2026-11-30", { Status: "DRAFT" }), inv("B", 1234.5, "2026-11-30", { CurrencyCode: "SGD" })], payout).invoice, null));
ok("two matches split by period end", () => assert.equal(t.pickInvoice([inv("OCT", 1234.5, "2026-10-31T00:00:00"), inv("NOV", 1234.5, "2026-11-30T00:00:00")], payout).invoice.InvoiceNumber, "NOV"));
ok("two matches, neither dated -> ambiguous", () => { const r = t.pickInvoice([inv("X", 1234.5, "2026-09-30"), inv("Y", 1234.5, "2026-10-31")], payout); assert.equal(r.invoice, null); assert.equal(r.ambiguous, true); });
ok("no match is not ambiguous", () => assert.equal(t.pickInvoice([inv("INV-2", 650, "2026-10-31")], payout).ambiguous, undefined));

console.log(`\n${n} assertions passed`);
