// Offline assertions over the pure helpers in workflow.ts: no Zapier or Wise
// calls, no credentials. `npm test` (Node >= 23 strips TypeScript types natively).
// workflow.ts can't be imported as-is (createZapierSdk() and defineDurable()
// run at module load), so the two imports are stubbed in a temporary copy.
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
const tmp = join(dir, ".bill-under-test.ts");
writeFileSync(tmp, src);
let t;
try {
  t = await import(pathToFileURL(tmp).href);
} finally {
  unlinkSync(tmp);
}

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

// The shape the Xero `bill` trigger delivers (see payment-details-design.md).
const polled = {
  InvoiceID: "43e4d669-fb2a-4c15-8878-57611560314d",
  InvoiceNumber: "SS-2026-11-NASIR",
  Type: "ACCPAY",
  Status: "AUTHORISED",
  AmountDue: "450.00",
  AmountPaid: "0.00",
  CurrencyCode: "USD",
  UpdatedDateUTC: "/Date(1797023000000+0000)/",
  Contact: { ContactID: "e2e623af-408b-4d11-941b-a015ef031f0e", Name: "Nasri Nasir" },
};

ok("empty pings skip", () => {
  for (const p of [{}, null, "", { querystring: {} }, { name: "", querystring: {} }, '{"name":"","querystring":{}}', { data: {} }, { data: { id: "" } }]) {
    assert.equal(t.isEmptyPing(p), true, JSON.stringify(p));
  }
  for (const p of [{ foo: "bar" }, { querystring: { a: "1" } }, { flag: false }, { data: { id: "", x: [1] } }]) {
    assert.equal(t.isEmptyPing(p), false, JSON.stringify(p));
  }
});

ok("content without an InvoiceID throws, never skips", () => {
  for (const p of [{ foo: "bar" }, { flag: false }, { data: { id: "", x: [1] } }]) {
    assert.ok("error" in t.parseBill(p));
  }
});

ok("an approved bill parses with amounts as numbers", () => {
  const r = t.parseBill(polled);
  assert.ok("bill" in r);
  assert.equal(r.bill.amountDue, 450);
  assert.equal(r.bill.currency, "USD");
  assert.equal(r.bill.contactId, "e2e623af-408b-4d11-941b-a015ef031f0e");
  assert.equal(r.bill.number, "SS-2026-11-NASIR");
  assert.equal(r.bill.updatedDay, Math.floor(1797023000000 / 86400000));
});

ok("sales invoices and non-approved bills skip", () => {
  assert.ok("skip" in t.parseBill({ ...polled, Type: "ACCREC" }));
  assert.ok("skip" in t.parseBill({ ...polled, Status: "DRAFT" }));
  assert.ok("skip" in t.parseBill({ ...polled, Status: "PAID" }));
});

ok("an unreadable amount or currency is an error, never 0", () => {
  assert.ok("error" in t.parseBill({ ...polled, AmountDue: undefined }));
  assert.ok("error" in t.parseBill({ ...polled, AmountDue: "abc" }));
  assert.ok("error" in t.parseBill({ ...polled, CurrencyCode: "" }));
  assert.ok("error" in t.parseBill({ ...polled, Contact: {} }));
});

ok("ISO UpdatedDateUTC reads too", () => {
  const r = t.parseBill({ ...polled, UpdatedDateUTC: "2026-12-11T05:01:15" });
  assert.equal(r.bill.updatedDay, t.daysFromCivil(2026, 12, 11));
});

ok("reference: bill number, cleaned and capped", () => {
  assert.equal(t.transferReference({ number: "INV-26-0011", invoiceId: "x" }), "INV-26-0011");
  assert.equal(t.transferReference({ number: "SS-2026-11-NASIR", invoiceId: "x" }), "SS-2026-11-NASIR");
  assert.equal(t.transferReference({ number: "in_1Ti2QmCcKIYJxALVxSIN2nRh", invoiceId: "x" }), "in1Ti2QmCcKIYJxALV");
  assert.equal(t.transferReference({ number: null, invoiceId: "43e4d669-fb2a" }), "Bill 43e4d669");
  assert.equal(t.transferReference({ number: "###", invoiceId: "43e4d669-fb2a" }), "Bill 43e4d669");
});

const rows = [
  { contactId: "C1", currency: "SGD", recipientId: "1492362965", recipientName: "Brilliant" },
  { contactId: "C2", currency: "USD", recipientId: "", recipientName: null },
  { contactId: "C3", currency: "SGD", recipientId: "1", recipientName: null },
  { contactId: "C3", currency: "SGD", recipientId: "2", recipientName: null },
  { contactId: "C4", currency: "USD", recipientId: "abc", recipientName: null },
  { contactId: "C5", currency: "USD", recipientId: "1676972980", recipientName: "BG", payoutCurrency: "sgd" },
  { contactId: "C6", currency: "EUR", recipientId: "5", recipientName: null, payoutCurrency: "SGD" },
  { contactId: "C7", currency: "USD", recipientId: "6", recipientName: null, payoutCurrency: "S$" },
];

ok("recipient map: match on contact AND currency", () => {
  assert.deepEqual(t.pickRecipient(rows, { contactId: "c1", currency: "SGD" }), { recipientId: "1492362965", recipientName: "Brilliant", payoutCurrency: "SGD" });
  assert.ok("skip" in t.pickRecipient(rows, { contactId: "C1", currency: "USD" }), "wrong currency is no match");
  assert.ok("skip" in t.pickRecipient(rows, { contactId: "C9", currency: "SGD" }), "unmapped contact skips");
  assert.ok("skip" in t.pickRecipient(rows, { contactId: "C2", currency: "USD" }), "blank recipient skips");
  assert.ok("error" in t.pickRecipient(rows, { contactId: "C3", currency: "SGD" }), "two rows is an error");
  assert.ok("error" in t.pickRecipient(rows, { contactId: "C4", currency: "USD" }), "non-numeric id is an error");
});

ok("recipient map: an explicit Pay Out Currency converts; a bad one is an error", () => {
  assert.deepEqual(t.pickRecipient(rows, { contactId: "C5", currency: "USD" }), { recipientId: "1676972980", recipientName: "BG", payoutCurrency: "SGD" });
  assert.ok("skip" in t.pickRecipient(rows, { contactId: "C5", currency: "SGD" }), "the USD row doesn't serve SGD bills");
  assert.match(t.pickRecipient(rows, { contactId: "C6", currency: "EUR" }).error, /no EUR balance/);
  assert.match(t.pickRecipient(rows, { contactId: "C7", currency: "USD" }).error, /not a currency code/);
});

const live = { id: 1492362965, profileId: 80913588, currency: "SGD", active: true, ownedByCustomer: false };
ok("live recipient check stops the wrong currency", () => {
  assert.equal(t.checkRecipient(live, { currency: "SGD" }, "SGD"), null);
  assert.match(t.checkRecipient(live, { currency: "USD" }, "USD"), /receives SGD, but the bill is in USD/);
  assert.match(t.checkRecipient({ ...live, active: false }, { currency: "SGD" }, "SGD"), /no longer active/);
  assert.match(t.checkRecipient({ ...live, ownedByCustomer: true }, { currency: "SGD" }, "SGD"), /our own/);
  assert.match(t.checkRecipient({ ...live, profileId: 1 }, { currency: "SGD" }, "SGD"), /profile 1/);
  assert.match(t.checkRecipient(null, { currency: "SGD" }, "SGD"), /no recipient/);
  assert.equal(t.checkRecipient(live, { currency: "USD" }, "SGD"), null, "USD bill, map says pay out SGD");
  assert.match(t.checkRecipient({ ...live, currency: "USD" }, { currency: "USD" }, "SGD"), /map says pay out in SGD/);
});

ok("quote check: exact currency, amount and recipient; unreadable must be a Wise account", () => {
  const bill = { currency: "USD", amountDue: 450 };
  const q = { targetCurrency: "USD", targetAmount: 450, targetAccount: 1367557607, payOut: "BALANCE" };
  assert.equal(t.checkQuote(q, bill, "USD", "1367557607", false), null);
  assert.equal(t.checkQuote({ ...q, payOut: "BANK_TRANSFER" }, bill, "USD", "1367557607", true), null);
  assert.match(t.checkQuote({ ...q, payOut: "BANK_TRANSFER" }, bill, "USD", "1367557607", false), /isn't a Wise account/);
  assert.match(t.checkQuote({ ...q, targetCurrency: "SGD" }, bill, "USD", "1367557607", false), /not the bill's USD 450/);
  assert.match(t.checkQuote({ ...q, targetAmount: 449.99 }, bill, "USD", "1367557607", false), /not the bill's/);
  assert.match(t.checkQuote({ ...q, targetAccount: 1 }, bill, "USD", "1367557607", false), /not 1367557607/);
});

ok("quote check when converting: the bill's exact amount is SENT, paid out in the mapped currency", () => {
  const bill = { currency: "USD", amountDue: 450 };
  const q = { sourceCurrency: "USD", sourceAmount: 450, targetCurrency: "SGD", targetAmount: 577.31, targetAccount: 1676972980, payOut: "BANK_TRANSFER" };
  assert.equal(t.checkQuote(q, bill, "SGD", "1676972980", true), null);
  assert.match(t.checkQuote({ ...q, sourceAmount: 449 }, bill, "SGD", "1676972980", true), /not the bill's USD 450/);
  assert.match(t.checkQuote({ ...q, sourceCurrency: "SGD" }, bill, "SGD", "1676972980", true), /not the bill's USD 450/);
  assert.match(t.checkQuote({ ...q, targetCurrency: "USD" }, bill, "SGD", "1676972980", true), /paying out USD, not SGD/);
  assert.match(t.checkQuote({ ...q, targetAccount: 1 }, bill, "SGD", "1676972980", true), /not 1676972980/);
});

console.log(`\n${n} groups passed`);
