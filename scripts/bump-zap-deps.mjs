#!/usr/bin/env node
// Bump every live Zap's pinned Zapier packages to the latest release.
//
// Zaps keep exact pins (zap.json `dependencies` + `zapier_durable_version`,
// mirrored in each Zap's package.json), because a pin is what makes a publish
// reproducible. The cost is drift: Zapier ships @zapier/zapier-sdk most days,
// and on 2026-11-27 it started refusing publishes below a minimum SDK version,
// which left every Zap on an old pin unpublishable until someone bumped it.
// This script does that bump in one pass, so the monthly
// `bump-zap-sdk-versions` workflow can open a single PR for review.
//
// What it changes, per Zap directory:
//   - zap.json: `dependencies["@zapier/zapier-sdk"]`, `dependencies.zod` (only
//     where already pinned) and `zapier_durable_version`, top level and on any
//     deployment that pins its own. The publisher treats these as the source
//     of truth (see declaredDependencies in publish-changed-zaps.mjs), so
//     merging the PR republishes each bumped Zap on the new versions.
//   - package.json: the same three packages, where listed, so `npm run build`
//     type-checks against what will be published.
//
// What it skips:
//   - Zaps whose zap.json has a top-level `retired` key (the publisher never
//     republishes them either).
//   - Zaps with a top-level `owner_published` key: another Zapier user owns
//     them, so the publisher can't ship the bump and the pins would be wrong.
//   - Zaps with no enabled deployment. A disabled Zap runs nothing, so a bump
//     only adds a republish that can fail; bump it when it is re-enabled.
//   - Any pin already at or above the target (never downgrades).
//
// Release age: Zapier's runtime installs dependencies with
// `pnpm --config.minimumReleaseAge=1440` and rejects a direct dependency
// published less than 24 hours earlier, at RUN time, not at publish (see the
// vendored zapier-sdk skill, references/workflows.md). So the target is the
// newest release at least --min-age-days old (default 2, a margin over the
// 24h gate), never simply `latest`. Age only grows, so a PR whose pins clear
// the floor when it is opened stays safe however long it waits.
//
// zod follows the SDK: the target is the exact zod version the target SDK
// itself depends on, because the SDK's changelog asks callers who pass their
// own zod schemas to match it (0.122.0) and two copies of zod break the types.
//
// Usage:
//   node scripts/bump-zap-deps.mjs                      # dry run: print the plan
//   node scripts/bump-zap-deps.mjs --write              # edit zap.json + package.json
//   node scripts/bump-zap-deps.mjs --write --verify     # ...then npm install/build/test each bumped Zap
//   options: --sdk <ver> --durable <ver>  (default: newest release old enough)
//            --min-age-days <n>           (default 2; see "Release age")
//            --report <file>              (markdown report for the PR body)

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SDK = "@zapier/zapier-sdk";
const DURABLE = "@zapier/zapier-durable";

// ---- semver (plain x.y.z, which is all these packages publish) -------------
export function cmp(a, b) {
  const pa = String(a).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function parseArgs(argv) {
  const a = { write: false, verify: false, sdk: null, durable: null, report: null, minAgeDays: 2 };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--write") a.write = true;
    else if (x === "--verify") a.verify = true;
    else if (x === "--sdk") a.sdk = argv[++i];
    else if (x === "--durable") a.durable = argv[++i];
    else if (x === "--report") a.report = argv[++i];
    else if (x === "--min-age-days") a.minAgeDays = Number(argv[++i]);
    else throw new Error(`unknown argument ${x}`);
  }
  if (a.verify && !a.write) throw new Error("--verify needs --write");
  return a;
}

function npmView(spec, field) {
  const out = execFileSync("npm", ["view", spec, field, "--json"], { encoding: "utf8" }).trim();
  return out ? JSON.parse(out) : null;
}

// Newest stable x.y.z release published at least `minAgeDays` before `now`
// and not above the `latest` dist-tag (@zapier/zapier-sdk has stray 1.x
// releases from January 2026 that `latest` has never pointed at).
export function newestOldEnough(times, minAgeDays, now, latest) {
  const cutoff = now - minAgeDays * 86_400_000;
  return Object.entries(times)
    .filter(([v, t]) => /^\d+\.\d+\.\d+$/.test(v) && Date.parse(t) <= cutoff && (!latest || cmp(v, latest) <= 0))
    .map(([v]) => v)
    .sort(cmp)
    .pop() ?? null;
}

function pickVersion(pkg, minAgeDays) {
  const latest = npmView(pkg, "dist-tags")?.latest;
  const v = newestOldEnough(npmView(pkg, "time") || {}, minAgeDays, Date.now(), latest);
  if (!v) throw new Error(`no ${pkg} release is at least ${minAgeDays} day(s) old`);
  return v;
}

function assertOldEnough(spec, minAgeDays) {
  const [pkg, v] = [spec.slice(0, spec.lastIndexOf("@")), spec.slice(spec.lastIndexOf("@") + 1)];
  const t = (npmView(pkg, "time") || {})[v];
  if (!t || Date.now() - Date.parse(t) < minAgeDays * 86_400_000) {
    throw new Error(`${spec} was published ${t || "at an unknown time"}, under ${minAgeDays} day(s) ago; Zapier's runtime would reject it`);
  }
}

// ---- Which Zaps, and what changes -----------------------------------------

export function isLive(zap) {
  if (zap.retired) return { live: false, why: "retired" };
  if (zap.owner_published) return { live: false, why: "published by its owner, not the pipeline" };
  const deps = Array.isArray(zap.deployments) ? zap.deployments : [];
  const anyEnabled = deps.length ? deps.some((d) => d.enabled === true) : zap.enabled === true;
  return anyEnabled ? { live: true } : { live: false, why: "disabled" };
}

// Returns the bumped copy of a zap.json object plus a list of changes.
export function bumpZapObject(zap, target) {
  const next = JSON.parse(JSON.stringify(zap));
  const changes = [];
  const bumpDeps = (deps, where) => {
    if (!deps || typeof deps !== "object") return;
    for (const pkg of [SDK, "zod"]) {
      const cur = deps[pkg];
      if (typeof cur === "string" && cmp(cur, target[pkg]) < 0) {
        changes.push({ where, pkg, from: cur, to: target[pkg] });
        deps[pkg] = target[pkg];
      }
    }
  };
  const bumpDurable = (obj, where) => {
    const cur = obj.zapier_durable_version;
    if (typeof cur === "string" && cmp(cur, target[DURABLE]) < 0) {
      changes.push({ where, pkg: DURABLE, from: cur, to: target[DURABLE] });
      obj.zapier_durable_version = target[DURABLE];
    }
  };
  bumpDeps(next.dependencies, "zap.json");
  bumpDurable(next, "zap.json");
  for (const d of Array.isArray(next.deployments) ? next.deployments : []) {
    if (d.dependencies != null) bumpDeps(d.dependencies, `zap.json deployment ${d.name}`);
    if (d.zapier_durable_version != null) bumpDurable(d, `zap.json deployment ${d.name}`);
  }
  return { next, changes };
}

// Rewrite only the version strings, so the rest of a hand-formatted zap.json
// stays byte-identical, then prove the edit by re-parsing. Falls back to a
// full JSON rewrite only if the targeted edit doesn't land exactly.
export function rewriteText(text, changes, expected) {
  let out = text;
  for (const c of changes) {
    const key = c.pkg === DURABLE ? "zapier_durable_version" : c.pkg;
    const re = new RegExp(`("${key.replace(/[/.@-]/g, "\\$&")}"\\s*:\\s*)"${c.from.replace(/\./g, "\\.")}"`, "g");
    out = out.replace(re, `$1"${c.to}"`);
  }
  try {
    if (JSON.stringify(JSON.parse(out)) === JSON.stringify(expected)) return out;
  } catch {}
  return JSON.stringify(expected, null, 2) + "\n";
}

function bumpPackageJson(file, target) {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const pkg = JSON.parse(text);
  const changes = [];
  for (const pkgName of [SDK, DURABLE, "zod"]) {
    const cur = pkg.dependencies?.[pkgName];
    if (typeof cur === "string" && /^\d/.test(cur) && cmp(cur, target[pkgName]) < 0) {
      changes.push({ where: "package.json", pkg: pkgName, from: cur, to: target[pkgName] });
      pkg.dependencies[pkgName] = target[pkgName];
    }
  }
  if (changes.length) {
    // package.json keys are the package names themselves, durable included.
    let out = text;
    for (const c of changes) {
      const re = new RegExp(`("${c.pkg.replace(/[/.@-]/g, "\\$&")}"\\s*:\\s*)"${c.from.replace(/\./g, "\\.")}"`, "g");
      out = out.replace(re, `$1"${c.to}"`);
    }
    let ok = false;
    try { ok = JSON.stringify(JSON.parse(out)) === JSON.stringify(pkg); } catch {}
    writeFileSync(file, ok ? out : JSON.stringify(pkg, null, 2) + "\n");
  }
  return changes;
}

// ---- Verification: install, type-check, test --------------------------------

function run(cmd, args, cwd) {
  try {
    execFileSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8", timeout: 600_000 });
    return { ok: true };
  } catch (err) {
    const tail = `${err.stdout || ""}\n${err.stderr || ""}`.trim().split("\n").slice(-15).join("\n");
    return { ok: false, tail };
  }
}

// A Zap with no package.json: copy its .ts sources into a scratch dir, install
// the versions zap.json pins there, and run the repo's standard tsc command
// (durables-sdk.md, "Type-check before publishing").
export function verifyBare(dir, target) {
  const abs = join(REPO_ROOT, dir);
  const zap = JSON.parse(readFileSync(join(abs, "zap.json"), "utf8"));
  const tmp = mkdtempSync(join(tmpdir(), `zapcheck-${dir}-`));
  const result = { dir, steps: [], bare: true };
  try {
    const ts = readdirSync(abs).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    for (const f of ts) writeFileSync(join(tmp, f), readFileSync(join(abs, f)));
    const deps = { ...(zap.dependencies || {}), [DURABLE]: zap.zapier_durable_version || target[DURABLE] };
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ private: true, type: "module", dependencies: deps, devDependencies: { typescript: "latest" } }));
    const install = run("npm", ["install", "--no-audit", "--no-fund", "--no-package-lock"], tmp);
    result.steps.push({ step: "install", ...install });
    if (install.ok) {
      const entries = Array.isArray(zap.deployments)
        ? [...new Set(zap.deployments.map((d) => d.entry_file || "workflow.ts"))]
        : ["workflow.ts"];
      result.steps.push({
        step: "type-check",
        ...run("npx", ["tsc", "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
          "--strict", "--skipLibCheck", "--noEmit", "--allowImportingTsExtensions", ...entries.filter((e) => ts.includes(e))], tmp),
      });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  result.ok = result.steps.every((s) => s.ok);
  return result;
}

export function verifyDir(dir, target) {
  const abs = join(REPO_ROOT, dir);
  const pkgFile = join(abs, "package.json");
  if (!existsSync(pkgFile)) return verifyBare(dir, target);
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  const hasLock = existsSync(join(abs, "package-lock.json"));
  const hadDist = existsSync(join(abs, "dist"));
  const result = { dir, steps: [] };
  const install = run("npm", ["install", "--no-audit", "--no-fund", ...(hasLock ? [] : ["--no-package-lock"])], abs);
  result.steps.push({ step: "install", ...install });
  if (install.ok) {
    for (const s of ["build", "test"]) {
      if (pkg.scripts?.[s]) result.steps.push({ step: s, ...run("npm", ["run", s, "--silent"], abs) });
    }
  }
  rmSync(join(abs, "node_modules"), { recursive: true, force: true });
  if (!hadDist) rmSync(join(abs, "dist"), { recursive: true, force: true });
  result.ok = result.steps.every((s) => s.ok);
  return result;
}

// ---- Changelogs ----------------------------------------------------------------

// Sections of a package's CHANGELOG.md strictly newer than `from`, up to `to`.
function changelogDelta(pkg, from, to) {
  const dir = mkdtempSync(join(tmpdir(), "zapbump-"));
  try {
    const file = execFileSync("npm", ["pack", `${pkg}@${to}`, "--silent"], { cwd: dir, encoding: "utf8" }).trim().split("\n").pop();
    execFileSync("tar", ["xzf", file, "package/CHANGELOG.md"], { cwd: dir });
    const text = readFileSync(join(dir, "package", "CHANGELOG.md"), "utf8");
    const sections = text.split(/^## /m).slice(1).map((s) => ({ version: s.split("\n")[0].trim(), body: s }));
    return sections.filter((s) => cmp(s.version, from) > 0 && cmp(s.version, to) <= 0);
  } catch (err) {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Lines worth a reviewer's eye: in 0.x packages a minor release may break,
// and these words are how the changelogs announce it.
const FLAG = /\b(removed|breaking|no longer|renamed|deprecated|now throws|migration)\b/i;

function changelogMarkdown(pkg, from, to) {
  const delta = changelogDelta(pkg, from, to);
  if (delta == null) return [`Could not read the ${pkg} changelog; read it on npm before merging.`];
  const lines = [];
  const minors = delta.filter((s) => /### Minor Changes/.test(s.body));
  lines.push(`**${pkg} ${from} → ${to}**: ${delta.length} release(s), ${minors.length} with minor (possibly breaking, 0.x) changes.`);
  lines.push("");
  for (const s of minors) {
    const entries = s.body.split("### Minor Changes")[1].split(/^### /m)[0]
      .split(/^- /m).slice(1).map((e) => e.replace(/^[0-9a-f]{7}: /, "").split("\n")[0].trim());
    for (const e of entries) {
      const flagged = FLAG.test(e) ? "⚠️ " : "";
      lines.push(`- ${flagged}**${s.version}**: ${e.length > 300 ? e.slice(0, 297) + "…" : e}`);
    }
  }
  lines.push("");
  lines.push("<details><summary>Full changelog excerpt</summary>");
  lines.push("");
  for (const s of delta) lines.push(`## ${s.body.trim()}`, "");
  lines.push("</details>");
  return lines;
}

// ---- Main ------------------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sdkVersion = args.sdk || pickVersion(SDK, args.minAgeDays);
  const durableVersion = args.durable || pickVersion(DURABLE, args.minAgeDays);
  const zodVersion = npmView(`${SDK}@${sdkVersion}`, "dependencies")?.zod;
  if (!zodVersion || !/^\d+\.\d+\.\d+$/.test(zodVersion)) throw new Error(`${SDK}@${sdkVersion} has no exact zod pin`);
  for (const spec of [`${SDK}@${sdkVersion}`, `${DURABLE}@${durableVersion}`, `zod@${zodVersion}`]) assertOldEnough(spec, 1);
  const peer = npmView(`${DURABLE}@${durableVersion}`, "peerDependencies")?.[SDK];
  const target = { [SDK]: sdkVersion, [DURABLE]: durableVersion, zod: zodVersion };

  const dirs = readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && existsSync(join(REPO_ROOT, e.name, "zap.json")))
    .map((e) => e.name)
    .sort();

  const bumped = [];
  const skipped = [];
  // Changelog baseline per package: the pin most Zaps are on, so one Zap left
  // on an ancient pin doesn't turn the review into a hundred releases.
  const fromCounts = { [SDK]: new Map(), [DURABLE]: new Map() };
  for (const dir of dirs) {
    const file = join(REPO_ROOT, dir, "zap.json");
    const text = readFileSync(file, "utf8");
    const zap = JSON.parse(text);
    const live = isLive(zap);
    if (!live.live) { skipped.push({ dir, why: live.why }); continue; }
    const { next, changes } = bumpZapObject(zap, target);
    if (!changes.length) { skipped.push({ dir, why: "already current" }); continue; }
    for (const c of changes) {
      if (c.pkg in fromCounts && c.where === "zap.json") fromCounts[c.pkg].set(c.from, (fromCounts[c.pkg].get(c.from) || 0) + 1);
    }
    let pkgChanges = [];
    if (args.write) {
      writeFileSync(file, rewriteText(text, changes, next));
      pkgChanges = bumpPackageJson(join(REPO_ROOT, dir, "package.json"), target);
    }
    bumped.push({ dir, changes, pkgChanges });
  }

  const baseline = {};
  const outliers = {};
  for (const pkg of [SDK, DURABLE]) {
    const entries = [...fromCounts[pkg].entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
    baseline[pkg] = entries[0]?.[0] ?? null;
    outliers[pkg] = bumped
      .filter((b) => b.changes.some((c) => c.pkg === pkg && c.where === "zap.json" && cmp(c.from, baseline[pkg]) < 0))
      .map((b) => `\`${b.dir}\` (${b.changes.find((c) => c.pkg === pkg).from})`);
  }

  const verify = args.verify ? bumped.map((b) => { process.stderr.write(`verify ${b.dir}\n`); return verifyDir(b.dir, target); }) : [];

  // ---- Report ----
  const L = [];
  L.push(`Bumps every live Zap to **${SDK} ${sdkVersion}**, **${DURABLE} ${durableVersion}** and **zod ${zodVersion}** (the zod version that SDK release depends on). Each is the newest release at least ${args.minAgeDays} day(s) old, because Zapier's runtime rejects a dependency younger than 24 hours.`);
  if (peer) L.push(`${DURABLE} ${durableVersion} declares \`${SDK}\` peer range \`${peer}\`.`);
  L.push("");
  L.push(`**Merging republishes ${bumped.length} Zap(s)** through the normal publish pipeline: zap.json's pins replace the deployed ones. Skipped ${skipped.filter((s) => s.why !== "already current").length} retired, disabled or owner-published Zap(s).`);
  L.push("");
  if (args.verify) {
    const failed = verify.filter((v) => v.ok === false);
    L.push(failed.length
      ? `### ❌ ${failed.length} Zap(s) failed install, type-check or tests`
      : `### ✅ Every bumped Zap installs and type-checks on the new versions, and its tests pass`);
    L.push("");
    for (const v of failed) {
      const bad = v.steps.find((s) => !s.ok);
      L.push(`<details><summary><code>${v.dir}</code>: ${bad.step} failed</summary>`, "", "```", bad.tail, "```", "</details>", "");
    }
    const bare = verify.filter((v) => v.bare).length;
    L.push(`${verify.length - bare} Zap(s) ran their own \`npm run build\` and \`npm test\`; ${bare} with no package.json were type-checked with the repo's standard \`tsc\` command in a scratch directory.`, "");
  }
  L.push("### Changelog review");
  L.push("");
  L.push("Entries marked ⚠️ use the words changelogs use for breaking changes. Check each against the Zaps before merging.");
  L.push("");
  for (const [pkg, to] of [[SDK, sdkVersion], [DURABLE, durableVersion]]) {
    if (!baseline[pkg]) continue;
    L.push(`From ${baseline[pkg]}, the pin most bumped Zaps are on.`);
    if (outliers[pkg].length) L.push(`Older ${pkg} pins, whose earlier releases are not listed here: ${outliers[pkg].join(", ")}.`);
    L.push("", ...changelogMarkdown(pkg, baseline[pkg], to), "");
  }
  L.push("### Zaps");
  L.push("");
  L.push("| Zap | Changes |");
  L.push("|---|---|");
  for (const b of bumped) {
    const uniq = [...new Map(b.changes.map((c) => [c.pkg, `${c.pkg.replace("@zapier/", "")} ${c.from} → ${c.to}`])).values()];
    L.push(`| \`${b.dir}\` | ${uniq.join("<br>")} |`);
  }
  L.push("");
  const notBumped = skipped.filter((s) => s.why !== "already current");
  if (notBumped.length) {
    L.push(`<details><summary>Not bumped (${notBumped.length})</summary>`, "");
    for (const s of notBumped) L.push(`- \`${s.dir}\`: ${s.why}`);
    L.push("", "</details>");
  }
  let report = L.join("\n") + "\n";
  // A PR body holds 65,536 characters; drop the full excerpts before that.
  if (report.length > 60000) report = report.replace(/<details><summary>Full changelog excerpt<\/summary>[\s\S]*?<\/details>/g, "_Full changelog excerpt omitted for length; see the package's CHANGELOG.md on npm._");
  if (args.report) writeFileSync(args.report, report);
  else process.stdout.write(report);

  if (process.env.GITHUB_OUTPUT) {
    const failed = verify.filter((v) => v.ok === false).length;
    writeFileSync(process.env.GITHUB_OUTPUT,
      `bumped=${bumped.length}\nfailed=${failed}\nsdk=${sdkVersion}\ndurable=${durableVersion}\n`, { flag: "a" });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
