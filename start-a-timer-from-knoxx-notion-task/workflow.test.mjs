// Offline assertions over the pure helpers in workflow.ts — no Zapier calls,
// no credentials. `npm test` (Node >= 22.6 with --experimental-strip-types, or Node >= 23).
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
const tmp = join(dir, ".workflow-under-test.ts");
writeFileSync(tmp, src);
let m;
try {
  m = await import(pathToFileURL(tmp).href);
} finally {
  unlinkSync(tmp);
}
const { isAlreadyRunningError } = m;

// The real error from run 01a2966e-f186-75df-89d6-3a1d2b52edcb (ZAP-101), shape-for-shape.
const real = {
  name: "ZapierActionError",
  code: "ZAPIER_ACTION_ERROR",
  appKey: "HarvestCLIAPI",
  actionKey: "ae:595873",
  message:
    "Action execution failed: An error occurred while calling an API. {'message': \"can't restart a running timer\"}",
  errors: [
    {
      code: "partner_error",
      title: "Partner Error",
      detail: "An error occurred while calling an API. {'message': \"can't restart a running timer\"}",
      status: 200,
    },
  ],
};
assert.equal(isAlreadyRunningError(real), true, "real ZAP-101 error");
assert.equal(isAlreadyRunningError(new Error("can't restart a running timer")), true, "plain Error");
assert.equal(isAlreadyRunningError({ message: "x", errors: [{ detail: "Can\u2019t restart a running timer" }] }), true, "curly apostrophe, detail only");

// Every other failure must still throw.
assert.equal(isAlreadyRunningError(new Error("Task isn't active, Task isn't assigned to the project")), false, "ZAP-100 error");
assert.equal(isAlreadyRunningError(new Error("Harvest API returned 503")), false, "5xx");
assert.equal(isAlreadyRunningError({ message: "Time entry not found" }), false, "not found");
assert.equal(isAlreadyRunningError({ message: "can't start a running timer" }), false, "different verb");
for (const v of [null, undefined, "", 0, {}, { errors: "nope" }, { errors: [null, {}] }]) {
  assert.equal(isAlreadyRunningError(v), false, `non-error input ${JSON.stringify(v)}`);
}
console.log("workflow.test.mjs: all assertions passed");
