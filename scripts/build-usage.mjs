#!/usr/bin/env node
// Builds the data block in docs/usage.html, the public snapshot of Next Gen Zap
// task usage. The page is static: it never queries anything, so its numbers are
// only as fresh as the last run of this script.
//
//   node scripts/build-usage.mjs               run the queries with `bq` and rewrite the block
//   node scripts/build-usage.mjs --from <file> use results already fetched (see below)
//   node scripts/build-usage.mjs --dry-run     build and audit, but don't write
//
// By hand only, like the map: no CI runs this, and docs/ publishes only when
// someone runs the "Deploy Pages" workflow.
//
// Source: the BigQuery tables Fivetran loads from Zapier's workflow run history
// (work-flowers/fivetran-connectors, zapier-workflow-runs). Each query in
// scripts/usage-queries/ is the dataset of the same name in the private usage
// dashboard, unchanged. `bq` needs to be signed in to a Google account that can
// read the workflowers-analytics project.
//
// --from takes either a JSON object {periods: [...], daily: [...], ...} with one
// key per query, or a BigQuery API response whose single row carries that
// object as a JSON string (what a TO_JSON_STRING(STRUCT(...)) of all seven
// queries returns).
//
// THIS PAGE IS PUBLIC. Before writing, the script:
//   - replaces every Zapier workflow id with an opaque key (z1, z2, ...),
//   - renames Zaps matching docs/usage-overlay.json `aliases` (client names),
//     and drops their README links, since those READMEs name the client,
//   - refuses to write if any alias pattern still appears anywhere in the output.
// Readings, notes and the plan size come from the overlay, not from BigQuery.
//
// Embedding: in an iframe the page posts {type: "wf-usage-height", height} to
// its parent whenever its height changes, so a host page can size the frame to
// fit without an inner scrollbar. The work.flowers snippet (a Bullet
// custom-code block) is:
//
//   <iframe id="wf-usage" src="https://work-flowers.github.io/zapier-sdk/usage.html"
//     title="Zapier task usage" loading="lazy"
//     style="display:block;width:100%;height:4600px;border:0"></iframe>
//   <script>
//   window.addEventListener('message', function (e) {
//     if (e.origin !== 'https://work-flowers.github.io' || !e.data || e.data.type !== 'wf-usage-height') return;
//     var f = document.getElementById('wf-usage');
//     if (f) f.style.height = Math.ceil(e.data.height) + 'px';
//   });
//   </script>

import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HTML = join(ROOT, "docs", "usage.html");
const OVERLAY = join(ROOT, "docs", "usage-overlay.json");
const QUERIES = join(ROOT, "scripts", "usage-queries");
const PROJECT = "workflowers-analytics";
const DATASETS = ["periods", "daily", "daily_zaps", "movers", "runs_by_zap", "zap_periods", "zap_status"];
const REPO_TREE = "https://github.com/work-flowers/zapier-sdk/tree/main/";
const START = "<!--USAGE-DATA-START-->";
const END = "<!--USAGE-DATA-END-->";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const fromIdx = args.indexOf("--from");
const fromFile = fromIdx >= 0 ? args[fromIdx + 1] : null;
if (fromIdx >= 0 && !fromFile) fail("--from needs a file");

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

function fetchWithBq() {
  const out = {};
  for (const id of DATASETS) {
    const sql = readFileSync(join(QUERIES, `${id}.sql`), "utf8");
    process.stderr.write(`bq: ${id}\n`);
    const json = execFileSync(
      "bq",
      [`--project_id=${PROJECT}`, "query", "--nouse_legacy_sql", "--format=json", "--max_rows=100000", "--quiet"],
      { input: sql, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    );
    out[id] = JSON.parse(json || "[]");
  }
  return out;
}

function readFrom(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (raw && DATASETS.every((k) => k in raw)) return raw;
  // A BigQuery API response: find the cell holding the combined JSON string.
  for (const row of raw?.rows ?? []) {
    for (const cell of row.f ?? []) {
      if (typeof cell.v !== "string" || !cell.v.trimStart().startsWith("{")) continue;
      try {
        const o = JSON.parse(cell.v);
        if (DATASETS.every((k) => k in o)) return o;
      } catch {}
    }
  }
  fail(`${file} holds neither {${DATASETS.join(", ")}} nor a BigQuery response carrying it`);
}

// bq --format=json gives every value as a string; TO_JSON_STRING gives real types.
function coerce(v) {
  if (typeof v !== "string") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(v)) return Number(v);
  return v;
}
const normalise = (rows) => (rows ?? []).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, coerce(v)])));

// ---------------------------------------------------------------------------
// Scrub
// ---------------------------------------------------------------------------

// workflow id -> repo directory, from every zap.json (top level and deployments[]).
function readmeDirs() {
  const map = new Map();
  for (const dir of readdirSync(ROOT)) {
    const f = join(ROOT, dir, "zap.json");
    if (!existsSync(f)) continue;
    let zap;
    try { zap = JSON.parse(readFileSync(f, "utf8")); } catch { continue; }
    for (const d of [zap, ...(zap.deployments ?? [])]) if (d.workflow_id) map.set(d.workflow_id, dir);
  }
  return map;
}

function build(raw, overlay) {
  const data = Object.fromEntries(DATASETS.map((k) => [k, normalise(raw[k])]));
  const aliases = (overlay.aliases ?? []).map((a) => ({ re: new RegExp(a.match, "gi"), replace: a.replace }));
  const isAliased = (name) => aliases.some((a) => { a.re.lastIndex = 0; return a.re.test(name); });
  const alias = (name) => aliases.reduce((s, a) => s.replace(a.re, a.replace), String(name ?? ""));

  // Opaque keys, in a stable order (by name, then id) so a refresh reshuffles little.
  const names = new Map();
  for (const k of ["zap_status", "zap_periods", "daily_zaps", "movers"])
    for (const r of data[k]) if (r.workflow_id && !names.has(r.workflow_id)) names.set(r.workflow_id, r.zap);
  const ids = [...names.keys()].sort((a, b) => String(names.get(a)).localeCompare(String(names.get(b))) || a.localeCompare(b));
  const key = new Map(ids.map((id, i) => [id, `z${i + 1}`]));

  const dirs = readmeDirs();
  const zaps = ids.map((id) => {
    const original = names.get(id);
    const dir = isAliased(original) ? null : dirs.get(id) ?? null;
    return { key: key.get(id), readme_url: dir ? `${REPO_TREE}${dir}` : null };
  });

  const swap = (r) => {
    const o = { ...r };
    if ("workflow_id" in o) o.workflow_id = key.get(o.workflow_id) ?? "z0";
    if ("zap" in o && o.zap !== "Other Zaps") o.zap = alias(o.zap);
    if ("row_key" in o) o.row_key = `${o.day ?? o.period_start}/${o.workflow_id}`;
    return o;
  };
  for (const k of DATASETS) data[k] = data[k].map(swap);
  // Fivetran column names say "tokyo" but hold Singapore time (same offset as
  // the dashboard's queries use); leave them as the page code expects.

  const periods = data.periods;
  const current = periods.find((p) => p.is_current) ?? periods[0];
  const out = {
    generated_at: new Date().toISOString(),
    data_through: current?.data_through_tokyo ?? null,
    plan_tasks: overlay.plan_tasks ?? null,
    notes: overlay.notes ?? [],
    readings: overlay.readings ?? [],
    zaps,
    ...data,
  };

  // Last line of defence: no alias pattern may survive anywhere in the output.
  const text = JSON.stringify(out);
  for (const a of aliases) {
    a.re.lastIndex = 0;
    const m = text.match(a.re);
    if (m) fail(`scrub failed: "${m[0]}" still appears in the output`);
  }
  for (const id of names.keys()) if (text.includes(id)) fail(`scrub failed: workflow id ${id} still appears`);
  return out;
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

function write(out) {
  const html = readFileSync(HTML, "utf8");
  const a = html.indexOf(START), b = html.indexOf(END);
  if (a < 0 || b < a) fail(`markers ${START} / ${END} not found in docs/usage.html`);
  // Escape "<" so no value can close the <script> element it sits in.
  const json = JSON.stringify(out).replace(/</g, "\\u003c");
  const block = `${START}\n<script id="usage-data" type="application/json">${json}</script>\n`;
  writeFileSync(HTML, html.slice(0, a) + block + html.slice(b));
}

function fail(msg) {
  console.error(`build-usage: ${msg}`);
  process.exit(1);
}

const overlay = JSON.parse(readFileSync(OVERLAY, "utf8"));
const raw = fromFile ? readFrom(fromFile) : fetchWithBq();
const out = build(raw, overlay);

const published = [...new Set([...out.zap_status, ...out.zap_periods].map((r) => r.zap))].sort();
console.log(`Data through ${out.data_through} (Singapore). ${out.zaps.length} Zaps, ${out.zaps.filter((z) => z.readme_url).length} with README links.`);
for (const k of DATASETS) console.log(`  ${k}: ${out[k].length} rows`);
console.log(`Zap names as published:\n  ${published.join("\n  ")}`);
if (dryRun) console.log("--dry-run: docs/usage.html left unchanged.");
else { write(out); console.log("Wrote docs/usage.html."); }
