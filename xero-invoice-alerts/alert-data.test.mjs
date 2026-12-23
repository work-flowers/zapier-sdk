// Offline checks of missingForAlert, which decides whether a poller's payload
// can stand in for a paid GET /Invoices/{id}. No Zapier calls, no credentials.
// Run with `npm test` from this directory. All fixture data is made up; the
// shapes (string amounts on bills, numbers and /Date(ms)/ on sales invoices)
// are the ones the two poller types really send.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const stubs = [
  ['import { defineDurable, type DurableContext } from "@zapier/zapier-durable";', "type DurableContext = any; const defineDurable: any = () => null;"],
  ['import { createZapierSdk } from "@zapier/zapier-sdk";', "const createZapierSdk: any = () => ({});"],
  ['import { z } from "zod";', "const z: any = { unknown: () => ({}) };"],
];
let src = readFileSync(join(here, "workflow.ts"), "utf8");
for (const [from, to] of stubs) {
  assert.ok(src.includes(from), `import to stub not found: ${from}`);
  src = src.replace(from, to);
}
src += "\nexport { readInvoice, buildSalesInvoiceSlackText, buildBillSlackText };\n";
const dir = mkdtempSync(join(tmpdir(), "alert-data-test-"));
writeFileSync(join(dir, "h.ts"), src);
const { missingForAlert, readInvoice, buildSalesInvoiceSlackText, buildBillSlackText } = await import(
  pathToFileURL(join(dir, "h.ts")).href
);
rmSync(dir, { recursive: true, force: true });

const bill = (over = {}) => ({
  InvoiceID: "00000000-0000-0000-0000-000000000001",
  InvoiceNumber: "TEST-1",
  Type: "ACCPAY",
  Status: "AUTHORISED",
  Contact: { Name: "Example Vendor", FirstName: "Sam", EmailAddress: "sam@example.com" },
  Date: "2026-12-01T00:00:00",
  DueDate: "2026-12-31T00:00:00",
  CurrencyCode: "SGD",
  Total: "1225.00",
  AmountDue: "1225.00",
  TotalTax: "0.00",
  LineItems: [{ Description: "Work", Quantity: "1.0000", LineAmount: "1225.00", AccountCode: "490" }],
  ...over,
});
const sale = (over = {}) => ({
  InvoiceID: "00000000-0000-0000-0000-000000000002",
  InvoiceNumber: "TEST-2",
  Type: "ACCREC",
  Status: "DRAFT",
  Contact: { Name: "Example Customer" },
  Date: "/Date(1797465600000+0000)/",
  DueDate: "/Date(1798675200000+0000)/",
  CurrencyCode: "USD",
  Total: 180,
  AmountDue: 180,
  TotalTax: 0,
  LineItems: [{ Description: "Item", Quantity: 2, LineAmount: 180, AccountCode: "200" }],
  ...over,
});
const EMAIL = "email-subcontractor";
const BILL = "slack-bill-draft";
const SALE = "slack-sales-draft";

const cases = [
  // Complete payloads: no paid read.
  ["complete approved bill", bill(), EMAIL, []],
  ["complete draft bill", bill(), BILL, []],
  ["complete sales draft (zero tax counts as present)", sale(), SALE, []],
  // Fields an alert does not show never force a read.
  ["draft bill without email or line items", bill({ Contact: { Name: "V" }, LineItems: undefined }), BILL, []],
  ["vendor with no first name falls back to the name", bill({ Contact: { Name: "V", EmailAddress: "v@example.com" } }), EMAIL, []],
  ["approved bill, all lines coded elsewhere", bill({ Contact: {}, LineItems: [{ AccountCode: "620" }] }), EMAIL, []],
  // Gaps: read.
  ["approved bill, no line items", bill({ LineItems: undefined }), EMAIL, ["line items"]],
  ["approved bill, uncoded line", bill({ LineItems: [{ AccountCode: "620" }, {}] }), EMAIL, ["line item account code"]],
  ["approved bill, no email", bill({ Contact: { Name: "V" } }), EMAIL, ["contact email"]],
  ["approved bill, no due date", bill({ DueDate: undefined }), EMAIL, ["due date"]],
  ["draft bill, no total or number", bill({ Total: "", InvoiceNumber: undefined }), BILL, ["total", "invoice number"]],
  ["draft bill, no vendor or currency", bill({ Contact: undefined, CurrencyCode: undefined }), BILL, ["contact name", "currency"]],
  ["sales draft, empty line items", sale({ LineItems: [] }), SALE, ["line items"]],
  ["sales draft, line without an amount", sale({ LineItems: [{ Description: "x", Quantity: 1 }] }), SALE, ["line item details"]],
  ["sales draft, no tax or amount due", sale({ TotalTax: undefined, AmountDue: undefined }), SALE, ["amount due", "total tax"]],
];
for (const [name, raw, channel, expected] of cases) {
  assert.deepEqual(missingForAlert(readInvoice(raw), channel), expected, name);
}

// The alert built from a complete payload carries every field.
const salesText = buildSalesInvoiceSlackText(readInvoice(sale()));
assert.match(salesText, /\*Date:\* 2026-12-17\n\*Due Date:\* 2026-12-31/);
assert.match(salesText, /• Item — Qty: 2 \| Amount: USD 180\.00/);
assert.match(buildBillSlackText(readInvoice(bill())), /Amount: 1,225\.00 SGD\nDue Date: 2026-12-31/);

console.log(`ok: ${cases.length} missingForAlert cases, 3 rendering checks`);
