// Offline assertions over the real parsing helpers in workflow.ts — no Zapier
// calls, no credentials. Run with `npm test` from this directory (Node >= 23,
// which strips TypeScript types natively).
//
// workflow.ts can't be imported directly (createZapierSdk() and defineDurable()
// run at module load), so this harness stubs those two imports, appends a test
// export, writes a temporary .ts copy and imports it.
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const dir = dirname(fileURLToPath(import.meta.url));
let src = readFileSync(join(dir, "workflow.ts"), "utf8");
src = src
  .replace(
    'import { defineDurable } from "@zapier/zapier-durable";',
    "const defineDurable = (name: string, fn: unknown) => ({ name, fn });",
  )
  .replace(
    'import { createZapierSdk } from "@zapier/zapier-sdk";',
    "const createZapierSdk = () => ({ fetch: async (..._: unknown[]): Promise<any> => { throw new Error('no network in tests'); } });",
  )
  .replace(
    /import \{\n  createZapierSdk as createExperimentalSdk,\n  createZapierApi,\n  ZAPIER_BASE_URL,\n\} from "@zapier\/zapier-sdk\/experimental";/,
    "const createExperimentalSdk = () => ({}); const createZapierApi = (_: unknown) => ({}); const ZAPIER_BASE_URL = '';",
  );
if (src.includes("@zapier/")) throw new Error("unstubbed @zapier import left in source");
src += "\nexport const __test = { causeOf, extractAlert, signatureOf, titleOf, failureFromAlert, failureFromRun, pickRun, failingOperation, isEmptyPing, normalizeInput, normaliseMessage, alreadyCounted, hash53, ticketIndexKey, zapIndexKey, indexRowOf };\n";

const tmp = join(dir, ".parse-under-test.ts");
writeFileSync(tmp, src);
let t;
try {
  ({ __test: t } = await import(pathToFileURL(tmp).href));
} finally {
  unlinkSync(tmp);
}

const fixture = (name) => JSON.parse(readFileSync(join(dir, "fixtures", name), "utf8"));
let passed = 0;
const check = (label, fn) => {
  fn();
  passed++;
  console.log(`ok  ${label}`);
};

check("code-error alert parses", () => {
  const { alert } = t.extractAlert(fixture("had-an-error.json"));
  assert.equal(alert.kind, "error");
  assert.equal(alert.zapName, "slack-thread-to-notion-discussion");
  assert.equal(alert.workflowId, "01a05bff-37b5-7b12-b5aa-3bbafe623e84");
  assert.equal(alert.message, "SyntaxError: Expected ',', got '}'");
  assert.equal(
    t.signatureOf(alert.workflowId, t.failureFromAlert(alert)),
    "01a05bff-37b5-7b12-b5aa-3bbafe623e84 · Zap error · SyntaxError: Expected ',', got '}'",
  );
});

check("couldn't-run alert parses, hard-wrapped message re-joined", () => {
  const { alert } = t.extractAlert(fixture("couldnt-run.json"));
  assert.equal(alert.kind, "couldnt_run");
  assert.equal(alert.zapName, "gcal-event-updated-to-meeting-note");
  assert.equal(alert.workflowId, "019fb770-139b-74ca-bf9b-fec7ea0c9c3b");
  assert.equal(
    alert.message,
    "We couldn't confirm the outcome of your Zap run -- this is a Zapier-side issue, not a problem with your code.",
  );
  assert.ok(t.titleOf(alert.zapName, t.failureFromAlert(alert)).startsWith("gcal-event-updated-to-meeting-note · Couldn't run: We couldn't"));
});

check("needs-review alert parses: id from the approval link, name from the subject", () => {
  const { alert } = t.extractAlert(fixture("needs-review.json"));
  assert.equal(alert.kind, "needs_review");
  assert.equal(alert.zapName, "drive-invoice-to-xero");
  assert.equal(alert.workflowId, "019fa877-c2c2-72aa-962d-525aa58ebf0e");
  assert.equal(
    t.titleOf(alert.zapName, t.failureFromAlert(alert)),
    "drive-invoice-to-xero · Needs review: Zapier diagnosed a failed run and wants a fix approved in the editor",
  );
  assert.ok(t.signatureOf(alert.workflowId, t.failureFromAlert(alert)).startsWith("019fa877-c2c2-72aa-962d-525aa58ebf0e · Needs review · "));
});

check("needs-review: own alert skipped; changed template throws", () => {
  const self = fixture("needs-review.json");
  self.subject = "Needs review: zapier-error-email-to-triage";
  self.body_plain = "nothing parseable";
  assert.deepEqual(t.extractAlert(self), { skip: "self-alert" });
  const drift = fixture("needs-review.json");
  drift.body_plain = drift.body_plain.replace(/agma_approval_request/g, "something_else");
  assert.throws(() => t.extractAlert(drift), /did not parse/);
});

check("needs-review: escalation variant (agma_escalation) parses like an approval request", () => {
  const esc = fixture("needs-review.json");
  esc.body_plain = esc.body_plain.replace(/agma_approval_request/g, "agma_escalation");
  const { alert } = t.extractAlert(esc);
  assert.equal(alert.kind, "needs_review");
  assert.equal(alert.workflowId, "019fa877-c2c2-72aa-962d-525aa58ebf0e");
});

check("alreadyCounted: same run start minute only, and only when the run was found", () => {
  // Notion hands Last Seen back truncated to the minute.
  assert.equal(t.alreadyCounted("2026-11-19T06:49:00.000+00:00", "2026-11-19T06:49:29.308Z", true), true);
  assert.equal(t.alreadyCounted("2026-11-19T06:48:00.000+00:00", "2026-11-19T06:49:29.308Z", true), false);
  assert.equal(t.alreadyCounted("2026-11-19T06:49:00.000+00:00", "2026-11-19T06:49:29.308Z", false), false);
  assert.equal(t.alreadyCounted(null, "2026-11-19T06:49:29.308Z", true), false);
});

check("double-encoded payload is unwrapped", () => {
  const raw = JSON.stringify(JSON.stringify(fixture("had-an-error.json")));
  const { alert } = t.extractAlert(t.normalizeInput(raw));
  assert.equal(alert.workflowId, "01a05bff-37b5-7b12-b5aa-3bbafe623e84");
});

check("same fault with a different id or timestamp shares a signature", () => {
  const base = fixture("had-an-error.json");
  const a = structuredClone(base);
  const b = structuredClone(base);
  a.body_plain = a.body_plain.replace(
    "SyntaxError: Expected ',', got '}'",
    "Page 2f1e0c3a-1111-4222-8333-944445555666 failed at 2026-09-30T04:34:54Z",
  );
  b.body_plain = b.body_plain.replace(
    "SyntaxError: Expected ',', got '}'",
    "Page 9a8b7c6d-1111-4222-8333-944445555666 failed at 2026-10-01T11:00:00Z",
  );
  const sig = (f) => { const { alert } = t.extractAlert(f); return t.signatureOf(alert.workflowId, t.failureFromAlert(alert)); };
  assert.equal(sig(a), sig(b));
});

check("other mail from another sender is skipped, not thrown", () => {
  const r = t.extractAlert({ subject: "Your Zap \"x\" had an error", from: { email: "someone@example.com" }, body_plain: "hi" });
  assert.ok("skip" in r);
  const r2 = t.extractAlert({ subject: "What's New: 39 updated integrations", from: { email: "notifications@mail.zapier.com" }, body_plain: "hi" });
  assert.ok("skip" in r2);
});

check("this Zap's own alerts are skipped (2026-10-26 self-trigger loop)", () => {
  const byName = fixture("couldnt-run.json");
  byName.subject = 'Your Zap "zapier-error-email-to-triage" couldn\'t run';
  byName.body_plain = "nothing parseable";
  assert.deepEqual(t.extractAlert(byName), { skip: "self-alert" });
  const byId = fixture("had-an-error.json");
  byId.body_plain = byId.body_plain.replace(/zapier\.com\/workflow\/[0-9a-f-]{36}/i, "zapier.com/workflow/01a101d0-37d9-7174-add7-b0528051e06e");
  assert.deepEqual(t.extractAlert(byId), { skip: "self-alert" });
});

check("an alert whose body no longer parses THROWS (template drift must surface)", () => {
  const f = fixture("had-an-error.json");
  f.body_plain = "Something completely different";
  assert.throws(() => t.extractAlert(f), /did not parse/);
});

check("an unrelated object with no subject or sender throws", () => {
  assert.throws(() => t.extractAlert({ foo: "bar" }), /Unrecognised payload/);
});

check("empty-ping shapes are recognised; content is not", () => {
  for (const v of [{}, null, "", { querystring: {} }, undefined]) assert.equal(t.isEmptyPing(v), true, JSON.stringify(v));
  for (const v of [{ data: {} }, { data: { id: "" } }, { foo: "bar" }, { querystring: { a: 1 } }]) {
    assert.equal(t.isEmptyPing(v), false, JSON.stringify(v));
  }
});

// --- Run-based failures: parity with the worker's errorsDelta tickets --------
// Real run rows of slack-thread-to-notion-discussion, as the runs API returned
// them on 2026-10-03 (trimmed). ZAP-57 and ZAP-54 are the worker's tickets for
// these two failures; a recurrence must land on them, so signature and title
// must match the worker's byte for byte.
const WF = "01a05bff-37b5-7b12-b5aa-3bbafe623e84";
const syntaxRun = {
  id: "01a0f097-f9a2-76c3-b4f3-9484db5bef6c", kind: "live", status: "failed",
  durable_run_id: "01a0f097-fb43-7ca9-88d4-2404dd3c3fdd",
  created_at: "2026-09-30T04:34:46.813Z", updated_at: "2026-09-30T04:34:52.598Z",
  error: { code: "execution_failed", message: "SyntaxError: Expected ',', got '}'" },
};
const exhaustedRun = {
  id: "01a0e78d-c08f-7de4-8d35-3acdfb3b0fad", kind: "live", status: "failed",
  durable_run_id: "01a0e78d-c1c1-7a65-99b7-73cc2ff0ac20",
  created_at: "2026-09-28T10:27:01.896Z", updated_at: "2026-09-28T10:30:15.393Z",
  error: { code: "execution_failed", details: { name: "StepExhaustedError", message: 'Step "check-page-access" exhausted all retry attempts.' } },
};

check("run-based signature matches the worker's ticket ZAP-57", () => {
  const f = t.failureFromRun(syntaxRun);
  assert.equal(t.signatureOf(WF, f), `${WF} · execution_failed · SyntaxError: Expected ',', got '}'`);
  assert.equal(t.titleOf("slack-thread-to-notion-discussion", f), "slack-thread-to-notion-discussion · execution_failed: SyntaxError: Expected ',', got '}'");
});

check("run-based signature and step title match the worker's ticket ZAP-54", () => {
  const f = t.failureFromRun(exhaustedRun);
  assert.equal(t.signatureOf(WF, f), `${WF} · StepExhaustedError · Step "check-page-access" exhausted all retry attempts.`);
  f.failingStep = "check-page-access";
  assert.equal(t.titleOf("slack-thread-to-notion-discussion", f), "slack-thread-to-notion-discussion · StepExhaustedError in check-page-access");
});

check("pickRun matches the run that finished just before the email", () => {
  const ok = { id: "x", status: "finished", kind: "live", created_at: "2026-09-30T04:34:50Z", updated_at: "2026-09-30T04:34:53Z" };
  const draft = { ...syntaxRun, id: "draft", kind: "draft", updated_at: "2026-09-30T04:34:53.000Z" };
  const older = { ...exhaustedRun };
  const runs = [ok, draft, syntaxRun, older];
  assert.equal(t.pickRun(runs, Date.parse("2026-09-30T04:34:54Z"))?.id, syntaxRun.id);
  assert.equal(t.pickRun(runs, Date.parse("2026-09-28T10:30:17Z"))?.id, exhaustedRun.id);
  assert.equal(t.pickRun(runs, Date.parse("2026-10-01T00:00:00Z")), null, "nothing in the window");
});

check("failingOperation takes the last non-completed operation", () => {
  const ops = [
    { name: "find-thread-map", status: "completed" },
    { name: "flaky", status: "failed", error: { name: "Error", message: "first try" } },
    { name: "check-page-access", status: "exhausted", error: { name: "Error", message: "Notion page lookup failed (400)" } },
  ];
  assert.deepEqual(t.failingOperation(ops), { step: "check-page-access", cause: "Error: Notion page lookup failed (400)" });
  assert.deepEqual(t.failingOperation([]), { step: null, cause: null });
});

// --- 2026-12-09: renamed diagnosis emails, and causes behind StepExhaustedError
check("'Needs your attention' (escalation) parses; deployment suffix is not part of the name", () => {
  const { alert } = t.extractAlert(fixture("needs-attention.json"));
  assert.equal(alert.kind, "needs_review");
  assert.equal(alert.zapName, "zapier-partner-lead-status-to-notion");
  assert.equal(alert.workflowId, "01a20cf1-4f69-7f23-9c7b-5dec40831032");
});

check("'Fix ready for review' parses like 'Needs review'; 'Fix applied' is not an alert", () => {
  const ready = fixture("needs-review.json");
  ready.subject = "Fix ready for review: drive-invoice-to-xero";
  const { alert } = t.extractAlert(ready);
  assert.equal(alert.kind, "needs_review");
  assert.equal(alert.zapName, "drive-invoice-to-xero");
  const applied = fixture("needs-review.json");
  applied.subject = "Fix applied: drive-invoice-to-xero";
  applied.body_plain = applied.body_plain.replace(/agma_approval_request/g, "agma_fix_applied");
  assert.ok("skip" in t.extractAlert(applied));
});

check("renamed diagnosis emails for this Zap itself are skipped", () => {
  for (const subject of [
    "Needs your attention: zapier-error-email-to-triage",
    "Fix ready for review: zapier-error-email-to-triage",
  ]) {
    const f = fixture("needs-attention.json");
    f.subject = subject;
    f.body_plain = "nothing parseable";
    assert.deepEqual(t.extractAlert(f), { skip: "self-alert" }, subject);
  }
});

// The xero-invoice-alerts run of 2026-12-09, as the runs API returned it (trimmed).
const XERO_WF = "019fd4cc-6d23-7aa4-964a-ddc6cf489a1b";
const actionNotFoundRun = {
  id: "01a25851-0e30-7314-97ca-39cde72ddb11", kind: "live", status: "failed",
  durable_run_id: "01a25851-0e30-7314-97ca-39cde72ddb11",
  created_at: "2026-12-09T01:00:36.931Z", updated_at: "2026-12-09T01:03:26.580Z",
  error: {
    code: "execution_failed",
    message: 'Step "fetch-invoices" exhausted all retry attempts.',
    details: {
      code: "user", name: "StepExhaustedError",
      message: 'Step "fetch-invoices" exhausted all retry attempts.',
      cause: {
        code: "ZAPIER_VALIDATION_ERROR", name: "ZapierValidationError", statusCode: 400,
        message: "The action you are trying to use cannot be found.",
        errors: [{ code: "action_not_found", status: 400, title: "Action Not Found" }],
      },
    },
  },
};

check("causeOf prefers the API error code, then code, then name", () => {
  assert.equal(t.causeOf(actionNotFoundRun.error.details.cause), "action_not_found: The action you are trying to use cannot be found.");
  assert.equal(t.causeOf({ code: "X", message: "m" }), "X: m");
  assert.equal(t.causeOf({ name: "Error", message: "boom" }), "Error: boom");
  assert.equal(t.causeOf(null), null);
  assert.equal(t.causeOf({}), null);
});

check("a StepExhaustedError's cause is part of its signature, so causes don't share a ticket", () => {
  const f = t.failureFromRun(actionNotFoundRun);
  assert.equal(
    t.signatureOf(XERO_WF, f),
    `${XERO_WF} · StepExhaustedError · Step "fetch-invoices" exhausted all retry attempts. ← action_not_found: The action you are trying to use cannot be found.`,
  );
  const other = structuredClone(actionNotFoundRun);
  other.error.details.cause = { name: "Error", message: "Xero 429 rate limit for tenant 1a2b3c4d-1111-4222-8333-944445555666" };
  const sigOther = t.signatureOf(XERO_WF, t.failureFromRun(other));
  assert.notEqual(sigOther, t.signatureOf(XERO_WF, f));
  assert.ok(sigOther.endsWith("← Error: Xero 429 rate limit for tenant <id>"), sigOther);
  f.failingStep = "fetch-invoices";
  assert.equal(t.titleOf("xero-invoice-alerts", f), "xero-invoice-alerts · StepExhaustedError in fetch-invoices");
  assert.ok(f.message.includes("action_not_found"), "the ticket's Error Message shows the cause");
});

check("a long step message can't push the cause out of the signature", () => {
  const long = structuredClone(actionNotFoundRun);
  long.error.details.message = `Step "${"x".repeat(200)}" exhausted all retry attempts.`;
  assert.ok(t.signatureOf(XERO_WF, t.failureFromRun(long)).includes("← action_not_found"));
});

check("ticket index key: stable, short, and distinct per signature", () => {
  const sig = `${XERO_WF} · StepExhaustedError · Step "fetch-invoices" exhausted all retry attempts.`;
  assert.equal(t.ticketIndexKey(sig), t.ticketIndexKey(sig));
  assert.match(t.ticketIndexKey(sig), /^ticket:[0-9a-f]{14}$/);
  assert.notEqual(t.ticketIndexKey(sig), t.ticketIndexKey(`${sig} ← action_not_found: x`));
  assert.equal(t.hash53(""), t.hash53(""));
  assert.equal(t.zapIndexKey(XERO_WF), `zap:${XERO_WF}`);
});

check("index rows parse from find_record output; a miss or a row without a page id is null", () => {
  const hit = [{ record_id: "r1", old: { data: { f1: "zap:x", f2: "page-1", f3: "sig" } } }];
  assert.deepEqual(t.indexRowOf(hit), { recordId: "r1", pageId: "page-1", signature: "sig" });
  assert.deepEqual(t.indexRowOf([{ record_id: "r2", old: { data: { f1: "zap:x", f2: "page-2" } } }]), { recordId: "r2", pageId: "page-2", signature: "" });
  assert.equal(t.indexRowOf([]), null);
  assert.equal(t.indexRowOf(undefined), null);
  assert.equal(t.indexRowOf([{ record_id: "r3", old: { data: { f1: "zap:x", f2: "" } } }]), null);
});

console.log(`\n${passed} checks passed`);
