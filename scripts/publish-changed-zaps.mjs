#!/usr/bin/env node
// Publish the durable Zaps affected by a merge, and sync current_version_id
// (plus that version's version_created_at) back into each zap.json (repo rule 4).
//
// Consumes the same detection layer as the dry run (detectChangedZaps), then,
// for each affected deployment, mirrors the workflows-modify "direct publish"
// path: fetch the DEPLOYED version's metadata, rebuild source_files from the
// repo, and republish carrying that metadata forward — dependencies, durable
// version and app-versions. Getting the trigger-vs-manual start
// mode wrong silently drops a live trigger, so this script REFUSES (non-zero
// exit, nothing published) on anything ambiguous rather than guessing:
//
// The TRIGGER and the CONNECTION BINDINGS are not carried forward blindly:
// zap.json is their source of truth, the same way it is for the code. Bindings
// zap.json declares replace the deployed ones when they differ (added
// 2026-09-18, when enrich-contact-records swapped three enrichment connections
// for one and the carried-forward set would have left the new alias unbound —
// a publish that succeeds and then fails on the first run); a zap.json with no
// `connections` keeps the deployed set. App-version pins work the same way
// (added 2026-11-10): a pin zap.json declares replaces the deployed pin for
// that app, so a deprecated pin can be bumped by PR. Dependency versions
// follow the same rule (added 2026-11-27, when Zapier set a minimum SDK version
// that old deployments failed). Every republish compares the trigger
// zap.json declares against the deployed one, on the four fields that are
// actually Zapier's (selected_api, action, authentication_id, params — the rest
// of the block is repo annotation and a webhook_url readback). Identical, the
// deployed object goes back verbatim; different, the declared one replaces it.
// That means a PR touching only zap.json republishes when — and only when — it
// really did change the trigger, and a trigger edited in the Zapier UI is healed
// back to what the repo says. `--audit` shows that drift without publishing.
//
// A NEW Zap — one whose zap.json has no workflow_id and a `deploy` block with
// `state: "pending-create"` — takes the first-publish path instead: create the
// container (account-visible unless is_private is true, which is the only
// chance to set visibility), publish v1 from the metadata DECLARED in zap.json
// (there is no live version to read it off), disable it when
// `deploy.enable_on_publish` is false, then sync workflow_id /
// current_version_id / version_created_at / trigger_url / enabled back. So a brand-new Zap ships
// exactly like a change to an existing one: open a PR, merge it, CI publishes.
// Every subsequent change takes the republish path above.
//   - the workflow has an open draft (a direct publish would 409 anyway),
//   - the trigger signals disagree (saved trigger vs empty live triggers[]),
//   - a deployed source file has no counterpart in the repo,
//   - required metadata can't be read back.
//
// Auth: ZAPIER_CLIENT_ID / ZAPIER_CLIENT_SECRET in the environment.
//
// Usage:
//   node scripts/publish-changed-zaps.mjs --base <sha> --head <sha>            # PLAN only (no publish)
//   node scripts/publish-changed-zaps.mjs --base <sha> --head <sha> --execute  # publish + sync back
//   node scripts/publish-changed-zaps.mjs --audit                              # trigger drift report, no publish
//
// Without --execute it prints the plan and touches nothing — a deeper dry run.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, appendFileSync, readdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectChangedZaps } from "./detect-changed-zaps.mjs";

const REPO_ROOT = new URL("..", import.meta.url).pathname;

function parseArgs(argv) {
  const args = { base: null, head: null, execute: false, files: null, audit: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--execute") args.execute = true;
    else if (a === "--audit") args.audit = true;
    else if (a === "--base") args.base = argv[++i];
    else if (a === "--head") args.head = argv[++i];
    else if (a === "--files") {
      args.files = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) args.files.push(argv[++i]);
    }
  }
  if (!args.base) args.base = process.env.BASE_SHA || null;
  if (!args.head) args.head = process.env.HEAD_SHA || null;
  return args;
}

// Prefer an explicit --files list (e.g. from `gh pr view --json files`, which is
// correct regardless of merge strategy). Fall back to a base..head git diff.
function changedFiles(args) {
  if (args.files) return args.files;
  if (!args.base || !args.head) fail("Provide --files, or --base and --head (or BASE_SHA/HEAD_SHA).");
  const out = execFileSync("git", ["diff", "--name-only", args.base, args.head], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

// ---- Zapier SDK CLI wrappers --------------------------------------------

const CLIENT_ID = process.env.ZAPIER_CLIENT_ID || "";
const CLIENT_SECRET = process.env.ZAPIER_CLIENT_SECRET || "";

// The CLI ships in @zapier/zapier-sdk-cli (bin: zapier-sdk); name the package
// so `npx` resolves it on a clean runner.
function sdkArgs(rest) {
  return [
    "--yes",
    "--package",
    "@zapier/zapier-sdk-cli",
    "zapier-sdk",
    "--experimental",
    ...rest,
    "--credentials-client-id",
    CLIENT_ID,
    "--credentials-client-secret",
    CLIENT_SECRET,
    "--json",
  ];
}

// Run a CLI command and parse its JSON. execFileSync's own error message is the
// full command line (megabytes of inline source on a publish) with the server's
// actual complaint left on err.stderr — so failures rethrow the captured
// stderr/stdout instead, or the 2026-09-01 sweep publish failure repeats with
// nothing in the log but the command that failed.
//
// A transient server answer is retried, matched narrowly: Zapier's
// `ZAPIER_API_ERROR` whose message asks for a retry ("Couldn't validate the
// trigger configuration right now. Please retry."). That one is refused before
// any version is created, so retrying cannot double-publish. It stopped PR
// #374's 81-Zap publish run on the sixth Zap (2026-12-09).
export function isRetryableSdkFailure(output) {
  return /"code":\s*"ZAPIER_API_ERROR"/.test(output) && /Please retry/i.test(output);
}

const SDK_RETRY_DELAYS_MS = [15_000, 45_000];

function sdk(rest) {
  let raw;
  for (let attempt = 0; ; attempt++) {
    try {
      raw = execFileSync("npx", sdkArgs(rest), {
        cwd: REPO_ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      break;
    } catch (err) {
      const stderr = (err.stderr ?? "").toString().trim();
      const stdout = (err.stdout ?? "").toString().trim();
      if (attempt < SDK_RETRY_DELAYS_MS.length && isRetryableSdkFailure(stdout)) {
        process.stderr.write(`zapier-sdk ${rest[0]}: transient error, retrying in ${SDK_RETRY_DELAYS_MS[attempt] / 1000}s\n`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SDK_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      const detail = [stderr, stdout].filter(Boolean).join("\n--- stdout ---\n").slice(0, 4000);
      fail(
        `zapier-sdk ${rest[0]} failed (exit ${err.status ?? "?"})` +
          (detail ? `:\n${detail}` : ` — no stderr/stdout captured: ${String(err.message).slice(0, 300)}`),
      );
    }
  }
  return JSON.parse(raw);
}

// Create a workflow container with its visibility STATED, never defaulted.
// The CLI's create-workflow can only say `--private`: without it, is_private is
// left out of the request and Zapier's server-side default decides. That default
// made all five -peter Zaps private (PRs #176/#177, 2026-09-25/26) although every
// zap.json said `"is_private": false`, and visibility cannot be changed after
// creation. The SDK method sends is_private whenever it is given, so the create
// goes through it: installed once into a temp prefix (this repo has no
// package.json), then run with that prefix as cwd so the bare import resolves.
let sdkPrefix = null;
function createWorkflowExplicit(name, description, isPrivate) {
  if (!sdkPrefix) {
    sdkPrefix = mkdtempSync(join(tmpdir(), "zapier-sdk-"));
    execFileSync("npm", ["install", "--no-save", "--silent", "--prefix", sdkPrefix, "@zapier/zapier-sdk"], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  }
  const code = [
    'import { createZapierSdk } from "@zapier/zapier-sdk/experimental";',
    "const sdk = createZapierSdk({ credentials: { clientId: process.env.ZAPIER_CLIENT_ID, clientSecret: process.env.ZAPIER_CLIENT_SECRET } });",
    "const result = await sdk.createWorkflow(JSON.parse(process.env.CREATE_WORKFLOW_INPUT));",
    'process.stdout.write("\\n__CREATE_WORKFLOW_RESULT__" + JSON.stringify(result) + "\\n");',
  ].join("\n");
  let raw;
  try {
    raw = execFileSync("node", ["--input-type=module", "-e", code], {
      cwd: sdkPrefix,
      encoding: "utf8",
      env: {
        ...process.env,
        CREATE_WORKFLOW_INPUT: JSON.stringify({ name, description, private: isPrivate }),
      },
    });
  } catch (err) {
    const detail = [(err.stderr ?? "").toString().trim(), (err.stdout ?? "").toString().trim()]
      .filter(Boolean)
      .join("\n--- stdout ---\n")
      .slice(0, 4000);
    fail(`createWorkflow failed (exit ${err.status ?? "?"})` + (detail ? `:\n${detail}` : ""));
  }
  const line = raw.split("\n").find((l) => l.startsWith("__CREATE_WORKFLOW_RESULT__"));
  if (!line) fail(`createWorkflow printed no result — output: ${raw.slice(0, 2000)}`);
  return JSON.parse(line.slice("__CREATE_WORKFLOW_RESULT__".length));
}

// Some CLI responses wrap the payload in { data: ... }; some don't.
const unwrap = (x) => (x && typeof x === "object" && "data" in x ? x.data : x);

// Block for `ms` without async plumbing — this script is synchronous end to end
// (execFileSync throughout), and the only thing it ever waits on is Zapier's
// asynchronous trigger claim.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---- Publishing one deployment ------------------------------------------

function fail(msg) {
  throw new Error(msg);
}

// Build the source_files object to publish: exactly the file set that is
// currently deployed (its keys), with contents refreshed from the repo. The
// deployment's entry file fills the "workflow.ts" slot; every other deployed
// key must map 1:1 to a repo file of the same name (else we stop).
function buildSourceFiles(dir, deployedKeys, entryFile) {
  const out = {};
  for (const key of deployedKeys) {
    const repoRel = key === "workflow.ts" ? entryFile : key;
    const abs = join(REPO_ROOT, dir, repoRel);
    if (!existsSync(abs)) {
      fail(
        `Deployed source file "${key}" (repo ${dir}/${repoRel}) is missing from the repo — ` +
          `refusing to publish a different file set than what is live.`,
      );
    }
    out[key] = readFileSync(abs, "utf8");
  }
  return out;
}

// ---- Triggers ------------------------------------------------------------

// zap.json is the SOURCE OF TRUTH for a Zap's trigger, the same way it is for
// its code. Everything else on a republish is carried forward from the live
// version; the trigger is reconciled against what the repo declares.
//
// Only these four fields are Zapier's — everything else in a zap.json trigger
// block is repo annotation (trigger_note, notes, status, authentication_note,
// params_note, why_not_polling, manual_run_note, no_webhook_available) or a
// readback of what the server issued (webhook_url). They are never published and
// never compared. `authentication_id` and `params` are normalised because
// several catch-hook Zaps omit them entirely and would otherwise read as
// permanently changed.
export function triggerCore(t) {
  if (t === null || t === undefined) return null;
  return {
    selected_api: t.selected_api,
    action: t.action,
    authentication_id: t.authentication_id ?? null,
    params: t.params ?? {},
  };
}

// Stable, key-order-independent comparison of two trigger cores.
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

export function sameTrigger(a, b) {
  return stableStringify(triggerCore(a)) === stableStringify(triggerCore(b));
}

// A trigger that can't be claimed fails SILENTLY, so what the repo declares is
// validated before it is ever sent. Shared by the create and republish paths.
function validateTrigger(dir, trigger) {
  if (trigger === null) return trigger;
  if (!trigger.selected_api) fail(`${dir}: zap.json is missing trigger.selected_api`);
  if (!trigger.action) fail(`${dir}: zap.json is missing trigger.action`);
  // A bare, unversioned selected_api makes the trigger claim fail SILENTLY.
  if (!String(trigger.selected_api).includes("@")) {
    fail(
      `${dir}: trigger.selected_api "${trigger.selected_api}" is not version-pinned ` +
        `(expected e.g. "NotionCLIAPI@2.39.1") — an unversioned value fails the claim silently.`,
    );
  }
  const intervalProblem = xeroPollingIntervalProblem(trigger);
  if (intervalProblem) fail(`${dir}: ${intervalProblem}`);
  return trigger;
}

// ---- Xero pollers must declare their polling interval ----------------------
//
// A durable polling trigger polls about once a minute unless its params carry
// `_zap_polling_interval_minutes` — an undocumented key Zapier support offered
// on 2026-11-04 as a "temporary workaround", verified the same day on a Drive
// poller (15 → polls ~15–17 min apart, files batched per poll). Xero rate-limits
// PER TENANT at 5,000 calls/day; five 1-minute Xero pollers exhausted that on
// 2026-08-06 and took every Xero Zap down for ~10 hours. A Xero poller without
// the key is therefore refused rather than shipped. Push (REST hook) triggers
// make no polls and are exempt.
export const XERO_HOOK_TRIGGERS = new Set(["updated_invoice_v2"]);
export const MIN_XERO_POLLING_INTERVAL_MINUTES = 5;

export function xeroPollingIntervalProblem(trigger) {
  if (!trigger || !String(trigger.selected_api || "").startsWith("XeroCLIAPI@")) return null;
  if (XERO_HOOK_TRIGGERS.has(trigger.action)) return null;
  const v = trigger.params?._zap_polling_interval_minutes;
  if (v === undefined || v === null || v === "") {
    return (
      `Xero polling trigger "${trigger.action}" has no params._zap_polling_interval_minutes. ` +
      `Without it the poller runs ~1/min (~1,440 Xero calls/day against the tenant's 5,000). ` +
      `Declare it (e.g. 15) in zap.json.`
    );
  }
  if (!Number.isInteger(v) || v < MIN_XERO_POLLING_INTERVAL_MINUTES) {
    return (
      `Xero polling trigger "${trigger.action}" has params._zap_polling_interval_minutes = ${JSON.stringify(v)}; ` +
      `it must be an integer ≥ ${MIN_XERO_POLLING_INTERVAL_MINUTES} (a number, not a string).`
    );
  }
  return null;
}

// A catch hook is the one trigger kind Zapier ISSUES a URL for, and that URL is
// the only address an external sender (a Notion automation, Luma, Linear,
// another Zap) can call. Everything else claims a trigger on the app side.
//
// "Handed no URL at all" is NOT true of the readback, though: a Schedule
// trigger comes back from get-workflow with `details.webhook_url` set to a
// `/hooks/standard/...` endpoint — Zapier-internal plumbing that nothing
// external calls. The sync-back must therefore filter on trigger kind rather
// than on the presence of a URL. Before it did (2026-09-08, PR #160),
// republishing gcal-block-sweep published fine and then died in the sync-back
// with "Zapier reports catch URL ... but zap.json records none", leaving the
// repo one version behind and the run summary red. Every Schedule-triggered
// deployment would have failed the same way on its next republish.
function isCatchHookTrigger(trigger) {
  return String(trigger?.selected_api || "").startsWith("WebHookCLIAPI");
}

// Where a deployment's trigger block lives in zap.json: per-deployment for a
// multi-deployment dir (whatsapp-slack-bridge, esignatures-*, ...), top-level
// otherwise. A MISSING key is a refusal, not a fallback — publishing without
// --trigger silently unclaims the trigger and the Zap never fires, so "no
// trigger" has to be stated as `"trigger": null`.
export function resolveTriggerBlock(dir, dep) {
  const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
  let block;
  if (Array.isArray(zap.deployments)) {
    const d = zap.deployments.find((x) => x.workflow_id === dep.workflowId);
    if (!d) fail(`${dir}: no deployments[] entry with workflow_id "${dep.workflowId}" in zap.json`);
    block = d.trigger;
    if (block === undefined) {
      fail(
        `${dir}: deployments[] entry "${d.name || dep.workflowId}" must state "trigger" ` +
          `(a trigger config, or null for a manual workflow)`,
      );
    }
  } else {
    block = zap.trigger;
    if (block === undefined) {
      fail(`${dir}: zap.json must state "trigger" (a trigger config, or null for a manual workflow)`);
    }
  }
  return validateTrigger(dir, block ?? null);
}

// ---- Connection bindings: zap.json wins when it declares any ---------------
//
// publish wants { alias: { connectionId } }; zap.json stores { alias: id } —
// top-level, or per deployment in a multi-deployment dir when the entry has its
// own `connections`. Only a value shaped like a connection id (a UUID, or a
// legacy numeric id) is a binding; anything else is a repo note. A string
// note (`"note": "No workflow-body connections…"`) used to be sent to Zapier
// as `connections.note.connectionId`, which refused the publish and stopped
// PR #337's run at gws-new-user-provisioning (2026-11-27).
const CONNECTION_ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;
export function isConnectionId(value) {
  return typeof value === "string" && CONNECTION_ID_RE.test(value.trim());
}
export function declaredConnections(dir, dep) {
  const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
  let source = zap.connections;
  if (Array.isArray(zap.deployments)) {
    const d = zap.deployments.find((x) => x.workflow_id === dep.workflowId);
    if (d && d.connections !== undefined) source = d.connections;
  }
  const out = {};
  for (const [alias, value] of Object.entries(source || {})) {
    if (!isConnectionId(value)) continue;
    out[alias] = { connectionId: value.trim() };
  }
  return Object.keys(out).length ? out : null;
}

// Alias → id, in either shape, order-insensitive.
export function connectionIds(c) {
  const out = {};
  for (const [alias, v] of Object.entries(c || {})) {
    const id = v && typeof v === "object" ? v.connectionId ?? v.connection_id ?? null : v;
    if (typeof id === "string") out[alias] = id;
  }
  return out;
}

export function sameConnections(a, b) {
  const norm = (c) => JSON.stringify(Object.entries(connectionIds(c)).sort());
  return norm(a) === norm(b);
}

// ---- App-version pins: zap.json wins for the apps it pins -------------------
//
// Added 2026-11-10, when Zapier deprecated TableCLIAPI 1.26.0 with a deadline
// and three Zaps pinned it: the republish path carried the deployed
// app_versions forward verbatim, so bumping the pin in zap.json would have
// republished 1.26.0 again and the bump could only ship by a direct publish.
//
// A pin zap.json declares (top-level `app_versions`, or a deployment's own
// non-null `app_versions`) REPLACES the deployed pin for that implementation;
// deployed pins for apps zap.json does not mention are kept, and a zap.json
// with no pins keeps the deployed set. Entries are matched by
// implementation_name, not by alias key, because the two sides may key the
// same app differently ("slack" vs "SlackCLIAPI"). Non-object values are notes.
export function declaredAppVersions(dir, dep) {
  const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
  let source = zap.app_versions;
  if (Array.isArray(zap.deployments)) {
    const d = zap.deployments.find((x) => x.workflow_id === dep.workflowId);
    if (d && d.app_versions != null) source = d.app_versions;
  }
  const out = {};
  for (const [key, v] of Object.entries(source || {})) {
    if (v && typeof v === "object" && typeof v.implementation_name === "string" && typeof v.version === "string") {
      out[key] = { implementation_name: v.implementation_name, version: v.version };
    }
  }
  return Object.keys(out).length ? out : null;
}

// Deployed pins with every implementation zap.json pins replaced by its pin.
export function mergeAppVersions(deployed, declared) {
  if (declared == null) return deployed ?? null;
  const pinned = new Set(Object.values(declared).map((v) => v.implementation_name));
  const out = {};
  for (const [key, v] of Object.entries(deployed || {})) {
    if (!pinned.has(v?.implementation_name)) out[key] = v;
  }
  return Object.assign(out, declared);
}

// implementation_name → version, order- and key-insensitive.
export function appVersionPins(a) {
  const out = {};
  for (const v of Object.values(a || {})) {
    if (v && typeof v.implementation_name === "string") out[v.implementation_name] = v.version ?? null;
  }
  return out;
}

export function sameAppVersions(a, b) {
  const norm = (x) => JSON.stringify(Object.entries(appVersionPins(x)).sort());
  return norm(a) === norm(b);
}

// ---- Dependency pins: zap.json wins for the packages it pins ----------------
//
// Added 2026-11-27, when Zapier began refusing publishes on an old SDK
// ("below-minimum-sdk-version: @zapier/zapier-sdk dependency '0.91.0' is below
// the minimum required version '0.107.0'"). The republish path carried the
// deployed dependencies forward verbatim, so every existing Zap still on an
// old SDK could no longer be republished at all, and bumping the version in
// zap.json did nothing. Same rule as app-version pins: a package zap.json
// declares (top-level `dependencies`, or a deployment's own non-null
// `dependencies`) REPLACES the deployed version of that package; deployed
// packages zap.json does not mention are kept; no declaration keeps the
// deployed set. zap.json mirrors the deployed versions (repo rule 4), so a
// Zap whose zap.json was never edited republishes exactly as before.
export function declaredDependencies(dir, dep) {
  const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
  let source = zap.dependencies;
  if (Array.isArray(zap.deployments)) {
    const d = zap.deployments.find((x) => x.workflow_id === dep.workflowId);
    if (d && d.dependencies != null) source = d.dependencies;
  }
  const out = {};
  for (const [pkg, v] of Object.entries(source || {})) {
    if (typeof v === "string" && v.trim() !== "") out[pkg] = v.trim();
  }
  return Object.keys(out).length ? out : null;
}

// Deployed dependencies with every package zap.json pins replaced by its pin.
export function mergeDependencies(deployed, declared) {
  if (declared == null) return deployed ?? null;
  return Object.assign({}, deployed || {}, declared);
}

// The durable runtime moves in step with the SDK (every live pairing in this
// repo bumps both together), so it follows the same rule: a version zap.json
// declares (top-level `zapier_durable_version`, or a deployment's own) replaces
// the deployed one; none keeps it.
export function declaredDurableVersion(dir, dep) {
  const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
  let v = zap.zapier_durable_version;
  if (Array.isArray(zap.deployments)) {
    const d = zap.deployments.find((x) => x.workflow_id === dep.workflowId);
    if (d && d.zapier_durable_version != null) v = d.zapier_durable_version;
  }
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

export function sameDependencies(a, b) {
  const norm = (x) => JSON.stringify(Object.entries(x || {}).sort());
  return norm(a) === norm(b);
}

// ---- First publish of a brand-new Zap -----------------------------------

// Read the `deploy` block a not-yet-created Zap declares, and fail loudly on
// anything missing. Nothing here can be inferred from Zapier — there is no live
// version to read metadata off — so zap.json is the only source of truth, and a
// silent default (wrong visibility, a dropped trigger) is unrecoverable or
// invisible. Every field is therefore required to be explicit.
//
// A multi-deployment dir can also gain a NEW deployment: a `deployments[]` entry
// with no workflow_id and its own `deploy` block. Its fields come from the entry,
// falling back to the top level for what the dir shares (visibility,
// connections, dependencies, durable version, app-versions).
export function pendingDeploymentEntry(zap, depName) {
  if (!Array.isArray(zap.deployments)) return null;
  const hits = zap.deployments.filter(
    (x) => !x.workflow_id && x?.deploy?.state === "pending-create" && (x.name ?? null) === (depName ?? null),
  );
  if (hits.length !== 1) {
    throw new Error(
      `expected exactly one pending-create deployments[] entry named ${JSON.stringify(depName)}, found ${hits.length}`,
    );
  }
  return hits[0];
}

export function readCreateSpec(dir, dep) {
  const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
  let entry = null;
  if (Array.isArray(zap.deployments)) {
    try {
      entry = pendingDeploymentEntry(zap, dep?.name);
    } catch (err) {
      fail(`${dir}: ${err.message}`);
    }
    if (!entry.name) fail(`${dir}: a new deployments[] entry needs a unique "name" — the sync-back finds it by name`);
  }
  const src = entry ?? zap;
  const d = src.deploy;
  if (!d || d.state !== "pending-create") {
    fail(`${dir}: expected zap.json deploy.state === "pending-create"`);
  }
  const isPrivate = src.is_private ?? zap.is_private;
  const need = (value, what) => {
    if (value === undefined || value === null || value === "") fail(`${dir}: zap.json is missing ${what}`);
    return value;
  };

  // Visibility is settable ONLY at create time (repo rule 7), so it must be
  // stated rather than defaulted.
  if (typeof isPrivate !== "boolean") {
    fail(`${dir}: zap.json must state "is_private" (true/false) — visibility cannot be changed after create`);
  }
  // Likewise the start mode: publishing without --trigger silently unclaims a
  // trigger and the Zap never fires, so "no trigger" has to be deliberate.
  if (src.trigger === undefined) {
    fail(`${dir}: zap.json must state "trigger" (a trigger config, or null for a manual workflow)`);
  }
  if (typeof d.enable_on_publish !== "boolean") {
    fail(`${dir}: zap.json must state deploy.enable_on_publish (true/false)`);
  }

  const trigger = validateTrigger(dir, src.trigger);

  // The catch URL is READ BACK after publishing and written by replacing a
  // literal `"webhook_url": null`, so the key has to be there before the
  // publish or the readback lands nowhere. It is the only place the URL is
  // recorded, and losing it is silent: the repo keeps `trigger_url`, which is
  // Zapier-internal and answers an unauthenticated POST with 401, so the file
  // reads as if it holds the URL when it does not. This is what happened to
  // notion-review-to-company-logo on 2026-09-06 (PR #153) — published fine,
  // catch URL printed in the run summary, nothing in zap.json.
  if (trigger && isCatchHookTrigger(trigger) && trigger.webhook_url !== null) {
    const what = "webhook_url" in trigger ? `already set to ${JSON.stringify(trigger.webhook_url)}` : "absent";
    fail(
      `${dir}: a catch-hook trigger must declare "webhook_url": null before its first publish (${what}) — ` +
        `Zapier issues the URL at publish time and the sync-back needs the key to write it into.`,
    );
  }

  // publish wants { alias: { connectionId } }; zap.json stores { alias: id }.
  const connections = {};
  for (const [alias, value] of Object.entries(src.connections ?? zap.connections ?? {})) {
    // { alias: id }, or { alias: { connectionId, ...notes } } as whatsapp-slack-bridge stores it;
    // anything else is a note.
    const id = typeof value === "string" ? value : typeof value?.connectionId === "string" ? value.connectionId : null;
    if (id) connections[alias] = { connectionId: id };
  }

  return {
    workflowName: d.workflow_name || src.name || zap.name || dir,
    description: need(d.description, "deploy.description"),
    isPrivate,
    enableOnPublish: d.enable_on_publish,
    sourceFileKeys: Array.isArray(d.source_files) && d.source_files.length ? d.source_files : ["workflow.ts"],
    dependencies: need(src.dependencies ?? zap.dependencies, "dependencies"),
    durableVersion: need(src.zapier_durable_version ?? zap.zapier_durable_version, "zapier_durable_version"),
    connections: Object.keys(connections).length ? connections : null,
    appVersions: src.app_versions ?? zap.app_versions ?? null,
    trigger,
  };
}

// Returns { plan } when !execute, else { plan, workflowId, newVersionId, triggerUrl, webhookUrl }.
function createAndPublish(dir, dep, execute) {
  const spec = readCreateSpec(dir, dep);
  const startMode = spec.trigger === null ? "manual" : "trigger";

  const plan = {
    dir,
    name: dep.name,
    workflowId: null,
    fromVersion: null,
    create: true,
    workflowName: spec.workflowName,
    isPrivate: spec.isPrivate,
    startMode,
    enabled: spec.enableOnPublish,
    sourceFileKeys: spec.sourceFileKeys,
    entryFile: dep.entryFile || "workflow.ts",
    hasDependencies: true,
    hasConnections: spec.connections != null,
    hasAppVersions: spec.appVersions != null,
  };

  // Build source_files first: a create that succeeds followed by a read failure
  // would leave an orphan container behind.
  const sourceFiles = buildSourceFiles(dir, spec.sourceFileKeys, plan.entryFile);

  if (!execute) return { plan };

  // 1. Create the container. This is the ONLY chance to set visibility, so it
  // is sent explicitly either way (see createWorkflowExplicit) and read back.
  const created = unwrap(createWorkflowExplicit(spec.workflowName, spec.description, spec.isPrivate));
  const workflowId = created?.id || created?.workflow?.id || null;
  if (!workflowId) {
    fail(`${dir}: create-workflow returned no id — response: ${JSON.stringify(created)}`);
  }
  // Read it back from get-workflow rather than trusting the create response:
  // the server's view is what decides who can see the Zap.
  const readBack = unwrap(sdk(["get-workflow", workflowId]));
  const actualPrivate = readBack?.is_private ?? readBack?.workflow?.is_private;
  if (actualPrivate !== spec.isPrivate) {
    // Wrong visibility is unrecoverable, so the container must not survive to
    // be published. It has no version yet, so deleting it loses nothing.
    sdk(["delete-workflow", workflowId]);
    fail(
      `${dir}: Zapier created \`${workflowId}\` with is_private=${actualPrivate} although zap.json ` +
        `declares ${spec.isPrivate} — deleted it rather than publish a Zap whose visibility can never be fixed`,
    );
  }
  // Say the id NOW, before the publish. If the first publish fails (the
  // analyzer, a bad connection), the container already exists with no version
  // and the only way to find or delete it is this id — which otherwise appears
  // nowhere in the run log. Seen 2026-09-25 (PR #176).
  log(`- 🆕 created container \`${workflowId}\` — publishing v1…`);

  // 2. Publish v1 from the declared metadata.
  const rest = ["publish-workflow-version", workflowId, JSON.stringify(sourceFiles)];
  rest.push("--dependencies", JSON.stringify(spec.dependencies));
  rest.push("--zapier-durable-version", String(spec.durableVersion));
  if (spec.connections != null) rest.push("--connections", JSON.stringify(spec.connections));
  if (spec.appVersions != null) rest.push("--app-versions", JSON.stringify(spec.appVersions));
  if (startMode === "trigger") rest.push("--trigger", JSON.stringify(spec.trigger));
  else rest.push("--manual");
  const published = unwrap(sdk(rest));
  const newVersionId = published?.version?.id || published?.id || published?.version_id || null;
  if (!newVersionId) {
    fail(
      `${dir}: CREATED workflow ${workflowId} but its first publish returned no version id — ` +
        `response: ${JSON.stringify(published)}. The container now exists with no version; ` +
        `record its id in zap.json by hand before retrying.`,
    );
  }

  // 3. A publish always enables, so an intentionally-parked Zap is disabled
  //    right after (--enabled false is ignored on publish).
  if (!spec.enableOnPublish) {
    sdk(["disable-workflow", workflowId]);
  }

  // 4. Verify the start mode survived. The trigger claim is ASYNCHRONOUS and
  //    fails silently, so it is read back rather than trusted — and polled,
  //    because a claim made moments ago may not be visible on the first read.
  //    (The republish path can read once: it carries an already-live claim.)
  let after = unwrap(sdk(["get-workflow", workflowId]));
  let afterTriggers = Array.isArray(after?.triggers) ? after.triggers : [];
  for (let attempt = 0; startMode === "trigger" && afterTriggers.length === 0 && attempt < 5; attempt++) {
    sleepSync(3000);
    after = unwrap(sdk(["get-workflow", workflowId]));
    afterTriggers = Array.isArray(after?.triggers) ? after.triggers : [];
  }
  // A catch hook's external URL (details.webhook_url) can appear a few
  // seconds AFTER the trigger itself: supercut-to-youtube's first publish
  // (2026-11-20) read triggers[0] with details still null, so the sync-back
  // silently wrote no webhook_url. Keep polling until the URL is there.
  for (
    let attempt = 0;
    afterTriggers.length > 0 && isCatchHookTrigger(afterTriggers[0]) && !afterTriggers[0]?.details?.webhook_url && attempt < 10;
    attempt++
  ) {
    sleepSync(3000);
    after = unwrap(sdk(["get-workflow", workflowId]));
    afterTriggers = Array.isArray(after?.triggers) ? after.triggers : [];
  }
  if (afterTriggers.length > 0 && isCatchHookTrigger(afterTriggers[0]) && !afterTriggers[0]?.details?.webhook_url) {
    log(
      `- ⚠️ ${dir}: Zapier has not reported a catch URL after ~30s, so none is synced into zap.json. ` +
        `Read it with \`get-workflow ${workflowId}\` (.data.triggers[0].details.webhook_url) and add it to the trigger block by hand.`,
    );
  }
  if (startMode === "trigger" && afterTriggers.length === 0) {
    fail(
      `${dir}: CREATED and PUBLISHED but the trigger was never claimed (triggers[] still empty after ~15s) — ` +
        `the Zap will never fire. The container EXISTS: record workflow_id "${workflowId}" and ` +
        `current_version_id "${newVersionId}" in zap.json by hand (and flip deploy.state to "published") so a ` +
        `rerun does not create a second container, then fix the trigger and republish.`,
    );
  }
  if (startMode === "manual" && afterTriggers.length > 0) {
    fail(
      `${dir}: CREATED ${workflowId} (version ${newVersionId}) as manual but a trigger appeared unexpectedly — ` +
        `record both ids in zap.json by hand, then investigate.`,
    );
  }

  return {
    plan,
    workflowId,
    newVersionId,
    versionCreatedAt: createdAtOf(published),
    triggerUrl: after?.trigger_url || created?.trigger_url || null,
    // Only a catch hook is handed a URL (Schedule triggers report a /hooks/standard/ one that
    // nothing external calls — see isCatchHookTrigger); this is the URL external services call.
    webhookUrl: isCatchHookTrigger(afterTriggers[0]) ? afterTriggers[0]?.details?.webhook_url || null : null,
    enabled: typeof after?.enabled === "boolean" ? after.enabled : spec.enableOnPublish,
  };
}

function isMultiDeployment(dir) {
  return Array.isArray(JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8")).deployments);
}

// ---- Republishing an existing deployment ---------------------------------

// Returns { skipped } when there is nothing to do, { plan } when !execute, else
// { plan, newVersionId, triggerChanged, webhookUrl }.
function publishDeployment(dir, dep, currentVersionId, execute) {
  const id = dep.workflowId;
  if (!id) fail(`${dir}: deployment "${dep.name}" has no workflow_id`);
  if (!currentVersionId) fail(`${dir}: deployment "${dep.name}" has no current_version_id in zap.json`);

  // 1. Read back the deployed version's metadata (the authoritative source of
  //    what to carry forward — everything except the trigger).
  //    Read the version that is LIVE, not the one zap.json last recorded:
  //    Zapier republishes deployments itself (app-version moves), and comparing
  //    against the recorded version then reports "trigger matches what is live"
  //    while the live trigger differs. That skipped three stuck Xero pollers on
  //    2026-12-23 (PR #469). The sync-back still keys on the recorded id.
  const wf = unwrap(sdk(["get-workflow", id]));
  const liveVersionId = wf?.current_version?.id || wf?.current_version_id || currentVersionId;
  if (liveVersionId !== currentVersionId) {
    log(`- ⚠️ live version \`${liveVersionId}\` is newer than zap.json's \`${currentVersionId}\` (published outside this repo); comparing against the live one`);
  }
  const version = unwrap(sdk(["get-workflow-version", id, liveVersionId]));

  const deployedSources = version?.source_files || {};
  const deployedKeys = Object.keys(deployedSources);
  if (deployedKeys.length === 0) fail(`${dir}: deployed version ${liveVersionId} reported no source_files`);

  const deployedDependencies = version?.dependencies ?? null;
  const deployedDurableVersion = version?.zapier_durable_version ?? null;
  const deployedConnections = version?.connections ?? null;
  const deployedAppVersions = version?.app_versions ?? null;
  const deployedTrigger = version?.trigger ?? null;

  // 2. Reconcile the trigger against what the repo declares. zap.json wins, so
  //    a trigger edited here ships, and one edited in the Zapier UI is healed.
  const desired = resolveTriggerBlock(dir, dep);
  const triggerChanged = !sameTrigger(desired, deployedTrigger);

  // 2b. Same for the connection bindings, when zap.json declares any: a Zap
  //     that swaps an app has a new alias in its source, and carrying the
  //     deployed set forward would publish fine and fail on the first run with
  //     that alias unbound. A zap.json with no `connections` keeps the deployed
  //     set (it is not declaring anything).
  const declared = declaredConnections(dir, dep);
  const connectionsChanged = declared != null && !sameConnections(declared, deployedConnections);
  const connections = connectionsChanged ? declared : deployedConnections;

  // 2c. And for app-version pins: a pin zap.json declares replaces the
  //     deployed pin for that app (see declaredAppVersions).
  const appVersions = mergeAppVersions(deployedAppVersions, declaredAppVersions(dir, dep));
  const appVersionsChanged = !sameAppVersions(appVersions, deployedAppVersions);

  // 2d. And for dependency versions: a package zap.json pins replaces the
  //     deployed version of it (see declaredDependencies).
  const dependencies = mergeDependencies(deployedDependencies, declaredDependencies(dir, dep));
  const declaredDurable = declaredDurableVersion(dir, dep);
  const durableVersion = declaredDurable ?? deployedDurableVersion;
  const dependenciesChanged =
    !sameDependencies(dependencies, deployedDependencies) ||
    String(durableVersion ?? "") !== String(deployedDurableVersion ?? "");

  // 3. This deployment is only here because zap.json changed, and neither the
  //    trigger, the bindings, the app pins nor the dependency pins it declares
  //    differ from what is live: nothing to publish. (Checked BEFORE the draft refusal below, so an
  //    open draft can't fail a run that is a no-op.)
  if (!dep.bySource && !triggerChanged && !connectionsChanged && !appVersionsChanged && !dependenciesChanged) {
    return { skipped: "no-trigger-change", workflowId: id };
  }

  // 4. Refuse if an open draft exists — a direct publish would be rejected,
  //    and folding into a draft is a human decision (workflows-modify 6A).
  const drafts = unwrap(sdk(["list-workflow-drafts", id])) || [];
  if (Array.isArray(drafts) && drafts.length > 0) {
    fail(`${dir}: workflow ${id} has ${drafts.length} open draft(s); resolve them in the editor before CI can publish.`);
  }

  // 5. Zapier's own two signals must agree before we touch anything: a saved
  //    trigger with an empty live triggers[] (or vice versa) means the account
  //    state is already broken, and republishing over it would hide that.
  const liveTriggers = Array.isArray(wf?.triggers) ? wf.triggers : [];
  const hasSavedTrigger = deployedTrigger != null;
  const hasLiveTrigger = liveTriggers.length > 0;
  if (hasSavedTrigger !== hasLiveTrigger) {
    fail(
      `${dir}: trigger signals disagree for ${id} ` +
        `(saved trigger: ${hasSavedTrigger}, live triggers[]: ${hasLiveTrigger}). ` +
        `Refusing to publish — reconcile in the Zapier editor first.`,
    );
  }

  // 6. Start mode follows what the repo declares, not what is live.
  const startMode = desired === null ? "manual" : "trigger";

  // 7. Enabled state to preserve.
  const enabled = typeof wf?.enabled === "boolean" ? wf.enabled : undefined;

  // 8. Rebuild source_files from the repo (fresh contents, same file set).
  const sourceFiles = buildSourceFiles(dir, deployedKeys, dep.entryFile || "workflow.ts");

  const plan = {
    dir,
    name: dep.name,
    workflowId: id,
    fromVersion: currentVersionId,
    startMode,
    enabled,
    sourceFileKeys: deployedKeys,
    entryFile: dep.entryFile || "workflow.ts",
    hasDependencies: dependencies != null,
    hasConnections: connections != null,
    hasAppVersions: appVersions != null,
    triggerChanged,
    connectionsChanged,
    appVersionsChanged,
    dependenciesChanged,
    reason: [
      dep.bySource ? "source" : null,
      triggerChanged ? "trigger" : null,
      connectionsChanged ? "connections" : null,
      appVersionsChanged ? "app-versions" : null,
      dependenciesChanged ? "dependencies" : null,
    ]
      .filter(Boolean)
      .join(" + "),
    triggerFrom: triggerCore(deployedTrigger),
    triggerTo: triggerCore(desired),
    connectionsFrom: connectionIds(deployedConnections),
    connectionsTo: connectionIds(connections),
    appVersionsFrom: appVersionPins(deployedAppVersions),
    appVersionsTo: appVersionPins(appVersions),
    dependenciesFrom: { ...(deployedDependencies || {}), zapier_durable_version: deployedDurableVersion },
    dependenciesTo: { ...(dependencies || {}), zapier_durable_version: durableVersion },
  };

  if (!execute) return { plan };

  // 9. Publish, carrying every piece of metadata forward. The trigger and the
  //    bindings are the exceptions: unchanged, the deployed object goes back
  //    verbatim (so a field the canonical core doesn't model can't be dropped);
  //    changed, the repo's declared one replaces it.
  const rest = ["publish-workflow-version", id, JSON.stringify(sourceFiles)];
  if (dependencies != null) rest.push("--dependencies", JSON.stringify(dependencies));
  if (durableVersion != null) rest.push("--zapier-durable-version", String(durableVersion));
  if (connections != null) rest.push("--connections", JSON.stringify(connections));
  if (appVersions != null) rest.push("--app-versions", JSON.stringify(appVersions));
  if (startMode === "trigger") {
    rest.push("--trigger", JSON.stringify(triggerChanged ? triggerCore(desired) : deployedTrigger));
  } else {
    rest.push("--manual");
  }
  // Never re-enable a parked Zap. `--enabled false` is NOT a valid shape — the
  // CLI's booleans take no value ("too many arguments ... 'false' was read as an
  // extra argument"), and the negation is the separate `--disabled` flag. It is
  // not trusted on its own either: a publish enables by default, so the state is
  // read back and forced down below.
  if (enabled === false) rest.push("--disabled");

  const published = unwrap(sdk(rest));
  const newVersionId = published?.version?.id || published?.id || published?.version_id || null;
  if (!newVersionId) fail(`${dir}: publish of ${id} returned no new version id — response: ${JSON.stringify(published)}`);

  // 10. A publish ENABLES the workflow. Force a parked Zap back down FIRST —
  //     before the trigger readback below, which can poll for ~15s — so the
  //     window in which it could fire is as short as possible. (disable-workflow
  //     keeps the catch URL, so nothing is lost by it.)
  let after = unwrap(sdk(["get-workflow", id]));
  if (enabled === false && after?.enabled !== false) {
    sdk(["disable-workflow", id]);
    after = unwrap(sdk(["get-workflow", id]));
    if (after?.enabled !== false) {
      fail(
        `${dir}: PUBLISHED ${newVersionId} on ${id} but it is still ENABLED after disable-workflow — ` +
          `this Zap was parked and must not run. Disable it in the Zapier UI now.`,
      );
    }
  }

  // 11. Verify the start mode survived. A NEW claim is asynchronous and fails
  //     silently, so it is polled like the create path; an unchanged trigger
  //     carries an already-live claim and reads back on the first try.
  let afterTriggers = Array.isArray(after?.triggers) ? after.triggers : [];
  for (
    let attempt = 0;
    triggerChanged && startMode === "trigger" && afterTriggers.length === 0 && attempt < 5;
    attempt++
  ) {
    sleepSync(3000);
    after = unwrap(sdk(["get-workflow", id]));
    afterTriggers = Array.isArray(after?.triggers) ? after.triggers : [];
  }
  if (startMode === "trigger" && afterTriggers.length === 0) {
    fail(`${dir}: PUBLISHED but the trigger was dropped (triggers[] empty) on ${id} — needs immediate attention.`);
  }
  if (startMode === "manual" && afterTriggers.length > 0) {
    fail(`${dir}: PUBLISHED but a trigger appeared unexpectedly on ${id} — needs attention.`);
  }
  // A claim can succeed on the WRONG trigger, which the presence check above
  // would wave through — so when we changed it, read the new version back.
  if (triggerChanged) {
    const newVersion = unwrap(sdk(["get-workflow-version", id, newVersionId]));
    if (!sameTrigger(newVersion?.trigger ?? null, desired)) {
      fail(
        `${dir}: PUBLISHED ${newVersionId} on ${id} but the new version's trigger is not the one zap.json ` +
          `declares — got ${JSON.stringify(triggerCore(newVersion?.trigger ?? null))}, ` +
          `expected ${JSON.stringify(triggerCore(desired))}. Needs immediate attention.`,
      );
    }
  }

  return {
    plan,
    newVersionId,
    versionCreatedAt: createdAtOf(published),
    triggerChanged,
    // Only a catch hook is handed a URL (see isCatchHookTrigger); a changed trigger can be issued a
    // NEW catch URL, which has to land back in zap.json.
    webhookUrl: isCatchHookTrigger(afterTriggers[0]) ? afterTriggers[0]?.details?.webhook_url || null : null,
    declaredWebhookUrl: desired?.webhook_url ?? null,
  };
}

// ---- zap.json sync-back --------------------------------------------------

// Replace ONLY the current_version_id value in place, leaving the rest of the
// file byte-for-byte. A JSON parse→stringify round-trip would reformat the whole
// file (e.g. re-encoding \uXXXX escapes as literal characters), producing noisy
// diffs on every publish. Version ids are unique, so we target the exact old id
// where it sits as a current_version_id value — which is the right deployment's
// entry in a multi-deployment file, since each carries a distinct id.
function syncBackVersionId(dir, oldVersionId, newVersionId) {
  const abs = join(REPO_ROOT, dir, "zap.json");
  const raw = readFileSync(abs, "utf8");
  const re = new RegExp('("current_version_id":\\s*")' + oldVersionId + '(")');
  if (!re.test(raw)) {
    fail(`${dir}: could not find current_version_id "${oldVersionId}" in zap.json to sync back`);
  }
  writeFileSync(abs, raw.replace(re, `$1${newVersionId}$2`));
}

// The publish response is the new version; its created_at is what zap.json
// records as version_created_at. Null when the response does not carry it, in
// which case main() reads the version back.
function createdAtOf(published) {
  const v = published?.version?.created_at ?? published?.created_at ?? null;
  return typeof v === "string" && v ? v : null;
}

// Index of the "{" opening the innermost JSON object that contains position
// `pos`, or -1. String-aware, so braces inside values do not count.
function enclosingObjectStart(raw, pos) {
  const stack = [];
  let inString = false;
  for (let i = 0; i < pos; i++) {
    const c = raw[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") stack.push(i);
    else if (c === "}") stack.pop();
  }
  return stack.length ? stack[stack.length - 1] : -1;
}

// Set version_created_at in the SAME object as `"current_version_id":
// "<versionId>"` — the right deployment's entry in a multi-deployment file,
// since each carries a distinct version id. Pure (text in, text out) and
// in-place like the other sync-backs, so the rest of the file stays
// byte-for-byte. It only overwrites a key that is already there (a string or
// null); a zap.json that never recorded version_created_at is left alone.
//
// Returns { raw, status }: "updated", "unchanged" (already that value), or
// "absent" (no version_created_at in that object).
export function setVersionCreatedAt(raw, versionId, createdAt) {
  const idRe = new RegExp('"current_version_id":\\s*"' + versionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"');
  const idMatch = idRe.exec(raw);
  if (!idMatch) throw new Error(`current_version_id "${versionId}" not found`);
  const owner = enclosingObjectStart(raw, idMatch.index);

  const keyRe = /("version_created_at":\s*)("(?:[^"\\]|\\.)*"|null)/g;
  for (let m; (m = keyRe.exec(raw)); ) {
    if (enclosingObjectStart(raw, m.index) !== owner) continue;
    const value = JSON.stringify(createdAt);
    if (m[2] === value) return { raw, status: "unchanged" };
    return {
      raw: raw.slice(0, m.index) + m[1] + value + raw.slice(m.index + m[0].length),
      status: "updated",
    };
  }
  return { raw, status: "absent" };
}

// Record the new version's created_at. Runs AFTER current_version_id has been
// synced, and never fails the run: the version is already live, and losing an
// annotation must not cost the version-id sync-back or the rest of the batch.
function syncBackVersionCreatedAt(dir, workflowId, newVersionId, createdAt) {
  try {
    let at = createdAt;
    if (!at) at = createdAtOf(unwrap(sdk(["get-workflow-version", workflowId, newVersionId])));
    if (!at) return `⚠️ Zapier reported no created_at for \`${newVersionId}\` — version_created_at left as it was`;
    const abs = join(REPO_ROOT, dir, "zap.json");
    const { raw, status } = setVersionCreatedAt(readFileSync(abs, "utf8"), newVersionId, at);
    if (status === "updated") writeFileSync(abs, raw);
    return null;
  } catch (err) {
    return `⚠️ could not sync version_created_at (${String(err.message).slice(0, 300)}) — fix it by hand`;
  }
}

// A changed catch-hook trigger can be issued a NEW catch URL, and that URL is
// what every external system POSTs to — so the readback has to land back in
// zap.json. Same in-place, value-targeted replacement as above (a JSON
// round-trip would re-encode every escape and reformat the whole file).
//
// Returns "changed" when it replaced a different URL, "recorded" when the repo
// held no URL for this deployment and one was written in, false when there was
// nothing to do. A deployment whose trigger is not a catch hook is handed no
// URL at all, so it lands on false.
export function syncBackWebhookUrl(dir, oldUrl, newUrl) {
  if (!newUrl || oldUrl === newUrl) return false;
  const abs = join(REPO_ROOT, dir, "zap.json");
  const raw = readFileSync(abs, "utf8");

  if (oldUrl) {
    const re = new RegExp('("webhook_url":\\s*")' + oldUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '(")');
    if (!re.test(raw)) {
      fail(`${dir}: could not find webhook_url "${oldUrl}" in zap.json to sync back`);
    }
    writeFileSync(abs, raw.replace(re, `$1${newUrl}$2`));
    return "changed";
  }

  // The repo holds no URL for this deployment — the pre-2026-09-06 first
  // publish dropped it silently (PR #153), and a republish is the next chance
  // to record it. Fill a declared null; refuse when there is no key to write
  // into, or when a multi-deployment file offers more than one and the right
  // one is ambiguous. Guessing would point the wrong Zap's senders at this URL.
  const nulls = raw.match(/"webhook_url":\s*null/g) || [];
  if (nulls.length !== 1) {
    fail(
      `${dir}: Zapier reports catch URL ${newUrl} but zap.json records none, and there ` +
        `${nulls.length === 0 ? "is no \"webhook_url\": null to write it into" : `are ${nulls.length} candidates to write it into`}. ` +
        `Add "webhook_url": "${newUrl}" to this deployment's trigger block by hand.`,
    );
  }
  writeFileSync(abs, raw.replace(/("webhook_url":\s*)null/, '$1"' + newUrl + '"'));
  return "recorded";
}

// Fill in the ids a first publish produced, and retire the `deploy` block's
// pending state. Same in-place, value-targeted replacement as above so the rest
// of the file stays byte-for-byte (a JSON round-trip would re-encode every
// escape and reformat the whole file).
// The [start, end) text span of the deployments[] entry named `name` — the
// object that directly owns `"name": "<name>"`. Used to scope a NEW
// deployment's first-publish sync-back, so a null in a sibling entry (or the
// top level) can never be filled with this deployment's ids.
export function deploymentSpan(raw, name) {
  const re = new RegExp('"name":\\s*' + JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
  const owners = [];
  for (let m; (m = re.exec(raw)); ) {
    const owner = enclosingObjectStart(raw, m.index);
    if (owner >= 0 && !owners.includes(owner)) owners.push(owner);
  }
  // The entry is an owner that sits DIRECTLY in the top-level "deployments"
  // array: after that key, with the root object as its parent (a nested
  // `"name"`, e.g. inside trigger params, has the entry as its parent instead).
  const depsAt = raw.indexOf('"deployments"');
  const root = raw.indexOf("{");
  const inDeps = owners.filter((o) => depsAt >= 0 && o > depsAt && enclosingObjectStart(raw, o) === root);
  if (inDeps.length !== 1) throw new Error(`found ${inDeps.length} deployments[] entries named ${JSON.stringify(name)}`);
  const start = inDeps[0];
  let depth = 0;
  let inString = false;
  for (let i = start; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return [start, i + 1];
  }
  throw new Error(`unterminated deployments[] entry ${JSON.stringify(name)}`);
}

export function syncBackFirstPublish(dir, { workflowId, newVersionId, triggerUrl, webhookUrl, enabled }, depName = null) {
  const abs = join(REPO_ROOT, dir, "zap.json");
  const full = readFileSync(abs, "utf8");
  // A new deployments[] entry: rewrite only that entry's text.
  let lo = 0;
  let hi = full.length;
  if (depName) {
    try {
      [lo, hi] = deploymentSpan(full, depName);
    } catch (err) {
      fail(`${dir}: ${err.message} — record workflow_id "${workflowId}" and current_version_id "${newVersionId}" by hand`);
    }
  }
  let raw = full.slice(lo, hi);

  const setNull = (key, value, required) => {
    if (value === null || value === undefined) return;
    const re = new RegExp('("' + key + '":\\s*)null');
    if (!re.test(raw)) {
      if (required) fail(`${dir}: could not find "${key}": null in zap.json to sync back`);
      return;
    }
    raw = raw.replace(re, '$1"' + value + '"');
  };

  setNull("workflow_id", workflowId, true);
  setNull("current_version_id", newVersionId, true);
  setNull("trigger_url", triggerUrl, false);

  // NOT optional when Zapier issued one. readCreateSpec refuses a catch-hook
  // trigger that does not declare `"webhook_url": null`, so a missing target
  // here means the file changed between that refusal and this write. Fail
  // naming the URL: it is live, it is what senders must call, and it exists
  // nowhere else in the repo once this process exits.
  if (webhookUrl) {
    const hookRe = /("webhook_url":\s*)null/;
    if (!hookRe.test(raw)) {
      fail(
        `${dir}: PUBLISHED, and Zapier issued catch URL ${webhookUrl}, but zap.json has no ` +
          `"webhook_url": null to write it into. Add "webhook_url": "${webhookUrl}" to the trigger ` +
          `block by hand — this URL is recorded nowhere else.`,
      );
    }
    raw = raw.replace(hookRe, '$1"' + webhookUrl + '"');
  }

  // Record what Zapier actually reports, so a parked Zap reads as parked.
  // Anchored to the top-level key (two-space indent) so a nested "enabled"
  // somewhere in the metadata can never be hit instead.
  if (typeof enabled === "boolean") {
    // A deployments[] entry's own keys sit at six spaces; the top level's at two.
    // `null` too: a pending-create entry may declare "enabled": null (unknown
    // until Zapier reports it). Matching only true/false failed the sync-back of
    // a deployment that had already published (run 45367888324, 2026-11-24).
    const re = depName ? /^(      "enabled":\s*)(?:true|false|null)/m : /^(  "enabled":\s*)(?:true|false|null)/m;
    if (!re.test(raw)) fail(`${dir}: could not find a top-level "enabled" in zap.json to sync back`);
    raw = raw.replace(re, "$1" + String(enabled));
  }

  const stateRe = /("state":\s*")pending-create(")/;
  if (!stateRe.test(raw)) fail(`${dir}: could not find deploy.state "pending-create" in zap.json`);
  raw = raw.replace(stateRe, "$1published$2");

  writeFileSync(abs, full.slice(0, lo) + raw + full.slice(hi));
}

// ---- main ----------------------------------------------------------------

function loadCurrentVersionId(dir, workflowId) {
  const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
  if (Array.isArray(zap.deployments)) {
    const d = zap.deployments.find((x) => x.workflow_id === workflowId);
    return d?.current_version_id || null;
  }
  return zap.current_version_id || null;
}

// ---- Drift audit ---------------------------------------------------------

// Compare EVERY Zap's declared trigger against the live one, and publish
// nothing. Because zap.json now wins on a republish, latent drift — most
// plausibly a selected_api version pin here that lags what Zapier actually has
// — would ship the first time that zap.json is touched for any reason. This is
// the way to see it coming.
function auditTriggers() {
  const dirs = readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "scripts" && e.name !== "node_modules")
    .map((e) => e.name)
    .filter((d) => existsSync(join(REPO_ROOT, d, "zap.json")))
    .sort();

  const rows = [];
  let checked = 0;
  for (const dir of dirs) {
    const zap = JSON.parse(readFileSync(join(REPO_ROOT, dir, "zap.json"), "utf8"));
    const deployments = Array.isArray(zap.deployments)
      ? zap.deployments
      : zap.workflow_id
        ? [{ name: zap.name || dir, workflow_id: zap.workflow_id, current_version_id: zap.current_version_id }]
        : [];
    for (const d of deployments) {
      if (!d.workflow_id || !d.current_version_id) continue;
      checked++;
      const dep = { name: d.name, workflowId: d.workflow_id };
      let desired;
      try {
        desired = resolveTriggerBlock(dir, dep);
      } catch (err) {
        rows.push({ dir, name: d.name, note: `⚠️ ${err.message}` });
        continue;
      }
      const version = unwrap(sdk(["get-workflow-version", d.workflow_id, d.current_version_id]));
      const live = version?.trigger ?? null;
      if (sameTrigger(desired, live)) continue;
      rows.push({ dir, name: d.name, live: triggerCore(live), repo: triggerCore(desired) });
    }
  }

  log(`## 🔍 Trigger drift audit — ${checked} deployment(s) checked`);
  log("");
  if (rows.length === 0) {
    log("**No drift.** Every declared trigger matches the one that is live.");
    return;
  }
  log(`**${rows.length} mismatch(es).** On the next republish of these, zap.json wins and the live trigger is replaced:`);
  log("");
  for (const r of rows) {
    log(`### \`${r.dir}\` → ${r.name || "—"}`);
    if (r.note) {
      log(`- ${r.note}`);
    } else {
      log(`- live: \`${JSON.stringify(r.live)}\``);
      log(`- repo: \`${JSON.stringify(r.repo)}\``);
    }
    log("");
  }
}

function log(line) {
  process.stdout.write(line + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.execute && (!CLIENT_ID || !CLIENT_SECRET)) {
    fail("ZAPIER_CLIENT_ID and ZAPIER_CLIENT_SECRET must be set to --execute.");
  }

  if (args.audit) {
    if (!CLIENT_ID || !CLIENT_SECRET) fail("ZAPIER_CLIENT_ID and ZAPIER_CLIENT_SECRET must be set to --audit.");
    auditTriggers();
    return;
  }

  const results = detectChangedZaps(changedFiles(args));
  // Source changed -> republish. Only zap.json changed -> a CANDIDATE: publish
  // just those whose declared trigger turns out to differ from the live one.
  // A Zap whose zap.json carries a top-level `retired` note is never
  // republished: it has stopped doing its job, so a shared change (a guard
  // copied into every Zap) gains it nothing, and its stale trigger pin can
  // refuse the publish and halt the run for every Zap after it, as
  // proposal-fee-to-deal-value did on PR #370. Its source then stays as
  // last deployed; revert a shared change there rather than publish it.
  const dirsWithKey = (key) =>
    new Set(
      results
        .filter((r) => r.kind === "durable")
        .map((r) => r.dir)
        .filter((dir) => {
          const file = join(REPO_ROOT, dir, "zap.json");
          return existsSync(file) && Boolean(JSON.parse(readFileSync(file, "utf8"))[key]);
        }),
    );
  const retired = dirsWithKey("retired");
  // `owner_published` marks a Zap owned by another Zapier user. Zapier lets only
  // the owner publish, and answers this account's list-workflow-drafts with
  // "Workflow not found", which halted the PR #486 run with 50-odd Zaps to go.
  const ownerPublished = dirsWithKey("owner_published");
  const toPublish = results.filter(
    (r) => r.kind === "durable" && (r.wouldRepublish || r.triggerCandidate) && !retired.has(r.dir) && !ownerPublished.has(r.dir),
  );
  const deployments = toPublish.flatMap((r) => r.affected.map((d) => ({ dir: r.dir, dep: d })));

  log(`## ${args.execute ? "🚀 Publishing" : "📋 Publish plan (dry)"} — ${deployments.length} deployment(s)`);
  log("");
  for (const dir of retired) log(`- ⏭️ \`${dir}\` is retired (\`retired\` in its zap.json): not republished`);
  for (const dir of ownerPublished) log(`- ⏭️ \`${dir}\` is published by its owner (\`owner_published\` in its zap.json): publish it from their Zapier account`);
  if (retired.size || ownerPublished.size) log("");

  if (deployments.length === 0) {
    log("No Zap source or trigger changed — nothing to publish.");
    return;
  }

  const synced = [];
  for (const { dir, dep } of deployments) {
    log(`### \`${dir}\` → ${dep.name || dep.workflowId || "(new Zap)"}`);

    // A Zap with no container on Zapier yet: create it and publish v1.
    if (dep.pendingCreate) {
      const result = createAndPublish(dir, dep, args.execute);
      const { plan } = result;
      log(
        `- 🆕 create + publish v1 — name: \`${plan.workflowName}\`, ` +
          `${plan.isPrivate ? "private" : "account-visible"}, start mode: **${plan.startMode}**, ` +
          `enabled on publish: ${plan.enabled}, files: ${plan.sourceFileKeys.join(", ")}`,
      );
      if (args.execute) {
        syncBackFirstPublish(dir, result, isMultiDeployment(dir) ? dep.name : null);
        const atWarning = syncBackVersionCreatedAt(dir, result.workflowId, result.newVersionId, result.versionCreatedAt);
        if (atWarning) log(`- ${atWarning}`);
        synced.push({ dir, workflowId: result.workflowId, newVersionId: result.newVersionId, created: true });
        log(`- ✅ created \`${result.workflowId}\`, published \`${result.newVersionId}\`; zap.json updated`);
        if (!plan.enabled) log(`- ⏸️ left DISABLED as declared — enable it when you cut the classic Zap over`);
        if (result.webhookUrl) log(`- 🔗 catch URL: ${result.webhookUrl}`);
      } else {
        log(`- would create the container and publish v1 from the \`deploy\` block in zap.json`);
      }
      log("");
      continue;
    }

    const currentVersionId = loadCurrentVersionId(dir, dep.workflowId);
    const result = publishDeployment(dir, dep, currentVersionId, args.execute);

    // zap.json changed but its trigger matches what is live: nothing to do.
    if (result.skipped) {
      log(`- ⏭️ \`zap.json\` changed but the trigger matches what is live — nothing published`);
      log("");
      continue;
    }

    const { plan, newVersionId } = result;
    log(
      `- reason: **${plan.reason}**, start mode: **${plan.startMode}**, enabled: ${plan.enabled}, ` +
        `files: ${plan.sourceFileKeys.join(", ")}`,
    );
    if (plan.triggerChanged) {
      log(`- 🎯 trigger change — zap.json wins:`);
      log(`  - live: \`${JSON.stringify(plan.triggerFrom)}\``);
      log(`  - repo: \`${JSON.stringify(plan.triggerTo)}\``);
    }
    if (plan.connectionsChanged) {
      log(`- 🔌 connection bindings change — zap.json wins:`);
      log(`  - live: \`${JSON.stringify(plan.connectionsFrom)}\``);
      log(`  - repo: \`${JSON.stringify(plan.connectionsTo)}\``);
    }
    if (plan.appVersionsChanged) {
      log(`- 📌 app-version pins change — zap.json wins:`);
      log(`  - live: \`${JSON.stringify(plan.appVersionsFrom)}\``);
      log(`  - repo: \`${JSON.stringify(plan.appVersionsTo)}\``);
    }
    if (plan.dependenciesChanged) {
      log(`- 📦 dependency versions change — zap.json wins:`);
      log(`  - live: \`${JSON.stringify(plan.dependenciesFrom)}\``);
      log(`  - repo: \`${JSON.stringify(plan.dependenciesTo)}\``);
    }
    if (args.execute) {
      syncBackVersionId(dir, currentVersionId, newVersionId);
      const atWarning = syncBackVersionCreatedAt(dir, dep.workflowId, newVersionId, result.versionCreatedAt);
      if (atWarning) log(`- ${atWarning}`);
      synced.push({ dir, workflowId: dep.workflowId, newVersionId, triggerChanged: plan.triggerChanged });
      log(`- ✅ published new version \`${newVersionId}\`; zap.json updated`);
      const hookSync = syncBackWebhookUrl(dir, result.declaredWebhookUrl, result.webhookUrl);
      if (hookSync === "changed") {
        log(`- 🔗 catch URL changed to ${result.webhookUrl} — synced back; REPOINT anything that POSTs to the old one`);
      } else if (hookSync === "recorded") {
        log(`- 🔗 catch URL ${result.webhookUrl} was missing from zap.json — recorded now (unchanged on Zapier)`);
      }
    } else {
      log(`- would republish from \`${plan.fromVersion}\` carrying deps forward` +
        (plan.connectionsChanged ? " with the declared connection bindings" : ", connections unchanged") +
        (plan.appVersionsChanged ? ", with the declared app-version pins" : ", app-versions unchanged") +
        (plan.dependenciesChanged ? ", with the declared dependency versions" : ""));
    }
    log("");
  }

  if (args.execute && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `synced=${JSON.stringify(synced)}\n`);
  }
}

// Only run as a CLI when invoked directly, not when imported (the trigger
// helpers above are unit-testable off-CI).
if (process.argv[1] && process.argv[1].endsWith("publish-changed-zaps.mjs")) {
  try {
    main();
  } catch (err) {
    log("");
    log(`❌ ${err.message}`);
    process.exit(1);
  }
}
