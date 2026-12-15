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
  email: "AR@Acme.com.sg",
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
  assert.deepEqual(r, { recipient: { id: "1690000001", name: "ACME PTE. LTD.", currency: "SGD", country: "SG", type: "SingaporeLocal", summary: "SGD account ending in 0001", email: "ar@acme.com.sg" } });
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
const contacts = t.parseXeroContacts({ Contacts: [
  { ContactID: "c1", Name: "Acme Pte Ltd", EmailAddress: "ar@acme.com.sg", ContactStatus: "ACTIVE" },
  { ContactID: "c2", Name: "Acme Billing", EmailAddress: "billing@acme.com.sg", ContactStatus: "ACTIVE" },
  { ContactID: "c3", Name: "Vanta Inc", EmailAddress: "AR@vanta.com", ContactStatus: "ACTIVE" },
  { ContactID: "c4", Name: "Old Vanta", EmailAddress: "old@vanta.com", ContactStatus: "ARCHIVED" },
  { ContactID: "c5", Name: "Ernest Choo", EmailAddress: "ernest@gmail.com", ContactStatus: "ACTIVE" },
  { ContactID: "c6", Name: "Seth Lee", EmailAddress: "seth@gmail.com", ContactStatus: "ACTIVE" },
  { ContactID: "c7", Name: "No Email", EmailAddress: "", ContactStatus: "ACTIVE" },
  { ContactID: "c8", Name: "Solo Co", EmailAddress: "hello@solo.io" },
] });
ok("archived contacts are left out", () => {
  assert.equal(contacts.length, 7);
  assert.equal(contacts.find((c) => c.contactId === "c3").email, "ar@vanta.com");
});
ok("exact email wins, case-insensitively", () => {
  const m = t.matchContact("ar@acme.com.sg", contacts);
  assert.equal(m.contact.contactId, "c1"); assert.equal(m.by, "email");
  assert.equal(t.matchContact(t.normalizeEmail("Ar@Vanta.com"), contacts).contact.contactId, "c3");
});
ok("domain fallback needs exactly one contact", () => {
  const m = t.matchContact("pay@solo.io", contacts);
  assert.equal(m.contact.contactId, "c8"); assert.equal(m.by, "domain");
  assert.equal(t.matchContact("pay@vanta.com", contacts).contact.contactId, "c3");
  const two = t.matchContact("other@acme.com.sg", contacts);
  assert.equal(two.contact, null); assert.match(two.reason, /2 Xero contacts use @acme.com.sg/);
});
ok("personal and own domains never domain-match", () => {
  assert.equal(t.matchContact("ernest@gmail.com", contacts).contact.contactId, "c5");
  const m = t.matchContact("someone@gmail.com", contacts);
  assert.equal(m.contact, null); assert.match(m.reason, /isn't a company domain/);
  assert.equal(t.matchContact("x@work.flowers", [{ contactId: "d", name: "Dennis", email: "dennis@work.flowers" }]).contact, null);
});
ok("no email, no match", () => {
  assert.equal(t.matchContact(null, contacts).contact, null);
  assert.equal(t.matchContact("new@nowhere.example", contacts).contact, null);
  assert.equal(t.normalizeEmail("not an email"), null);
});
ok("notes say how it matched, or what to fill in", () => {
  const r = t.parseRecipient(item).recipient;
  const hit = t.rowNotes(r, "2026-12-13", t.matchContact(r.email, contacts));
  assert.match(hit, /logged 2026-12-13 \(SingaporeLocal, SG, SGD account ending in 0001\)/);
  assert.match(hit, /filled in by same email \(ar@acme.com.sg\)/);
  const miss = t.rowNotes(r, "2026-12-13", t.matchContact("zz@nowhere.example", contacts));
  assert.match(miss, /not matched \(no Xero contact has zz@nowhere.example/);
  assert.match(miss, /Fill in Xero Contact ID/);
  assert.match(miss, /Pay Out Currency to SGD/);
});
ok("slack alert names the recipient, the reason and links the table", () => {
  const r = t.parseRecipient(item).recipient;
  const text = t.slackAlertText(r, "no Xero contact has zz@nowhere.example");
  assert.match(text, /\*ACME PTE. LTD.\* \(SGD, SGD account ending in 0001\)/);
  assert.match(text, /<https:\/\/tables.zapier.com\/app\/tables\/t\/01M9KK2SXHW7TT2WR8QGG6QVQD\|Wise Recipient Map>/);
  assert.match(text, /no Xero contact has zz@nowhere.example\./);
});
ok("calendar date from epoch ms", () => {
  assert.equal(t.isoDateFromEpochMs(Date.UTC(2026, 11, 13, 5)), "2026-12-13");
  assert.equal(t.isoDateFromEpochMs(Date.UTC(2024, 1, 29)), "2024-02-29");
  assert.equal(t.isoDateFromEpochMs(0), "1970-01-01");
});
console.log(`${n} tests passed`);
