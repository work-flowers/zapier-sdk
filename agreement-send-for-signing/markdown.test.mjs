// Offline checks of the Notion Markdown -> contract/email conversion — no
// Zapier calls, no credentials. Run with `npm test` from this directory.
//
// The converters live as copies in four Zaps (see normalizeNotionMarkdownV2's
// comment). This harness lifts the named functions out of each source file by
// brace matching, strips their types with Node's built-in type stripping, and
// runs them against fixtures shaped like real GET /v1/pages/{id}/markdown
// output with markdown_version=v2 (captured 2026-12-04 from an addendum, a
// newsletter issue and a blog post). It also fails if the four copies of the
// v2 normalizer drift apart.
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

/** Source text of top-level `function name(` or `const name =` declarations. */
function extract(src, name) {
  let start = src.search(new RegExp(`^(?:export )?(?:function ${name}\\(|const ${name}\\s*=)`, "m"));
  if (src.startsWith("export ", start)) start += "export ".length;
  if (start < 0) throw new Error(`${name} not found`);
  if (src.startsWith("const", start)) {
    const end = src.indexOf(";\n", start);
    return src.slice(start, end + 1);
  }
  let depth = 0;
  let i = src.indexOf("{", src.indexOf(")", start));
  for (let j = i; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unbalanced ${name}`);
}

async function load(file, names) {
  const src = readFileSync(join(root, file), "utf8");
  const body = names.map((n) => extract(src, n)).join("\n\n");
  const dir = mkdtempSync(join(tmpdir(), "md-test-"));
  const path = join(dir, "m.ts");
  writeFileSync(path, `${body}\nexport { ${names.filter((n) => !/^[A-Z_]+$/.test(n)).join(", ")} };\n`);
  try {
    return { mod: await import(pathToFileURL(path)), src };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let failures = 0;
let count = 0;
function check(name, actual, expected) {
  count++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`ok ${count} - ${name}`);
  else {
    failures++;
    console.error(`NOT OK ${count} - ${name}\n  expected ${e}\n  got      ${a}`);
  }
}
function has(name, text, needle) {
  check(name, text.includes(needle) ? needle : text, needle);
}
function lacks(name, text, needle) {
  check(`${name} (absent: ${needle})`, text.includes(needle), false);
}

// --- the four copies stay identical -----------------------------------------
const COPIES = [
  "agreement-send-for-signing/workflow.ts",
  "esignatures-send-for-signing/shared.ts",
  "notion-nda-to-esignatures-draft/workflow.ts",
  "notion-newsletter-to-buttondown/workflow.ts",
];
const normalizerTexts = COPIES.map((f) => extract(readFileSync(join(root, f), "utf8"), "normalizeNotionMarkdownV2"));
for (let i = 1; i < COPIES.length; i++) {
  check(`normalizer copy in ${COPIES[i]} matches ${COPIES[0]}`, normalizerTexts[i] === normalizerTexts[0], true);
}
const CONTRACT_COPIES = COPIES.slice(0, 3);
const contractTexts = CONTRACT_COPIES.map((f) => extract(readFileSync(join(root, f), "utf8"), "notionMarkdownToContract"));
for (let i = 1; i < CONTRACT_COPIES.length; i++) {
  check(`contract converter in ${CONTRACT_COPIES[i]} matches`, contractTexts[i] === contractTexts[0], true);
}
for (const f of [...COPIES, "legal-template-quarterly-export/workflow.ts"]) {
  check(`${f} reads Markdown as v2`, /\/markdown\?markdown_version=v2`/.test(readFileSync(join(root, f), "utf8")), true);
}

// --- fixtures (shapes copied from real v2 output) ----------------------------
const ADDENDUM = [
  "# PROJECT ADDENDUM",
  "",
  "<b>Company Flow Pte. Ltd. (t/a workFlowers) · UEN 202442050M</b>",
  "",
  "|  |  |",
  "| --- | --- |",
  "| <b>Addendum Reference</b> | AGR-26 |",
  "| <b>Client fee (per SOW)</b> | S\\$10,000 (excl. GST) |",
  "",
  'This Project Addendum ("<b>Addendum</b>") is made under the Consulting Agreement.',
  "",
  '<table header-row="true" header-column="true">',
  "<tr>",
  "<td>",
  "<b>Client introduced by</b>",
  "</td>",
  "<td>",
  "Company",
  "</td>",
  "</tr>",
  "</table>",
  "",
  "- take part in the D1 kick-off;",
  "  - nested sub-clause",
  "- build and test D2.",
  "",
  "Payment is made within <b>5 business days </b>of the Company receiving it.",
  "",
  "<quote>",
  "<b>Variation from standard terms</b>",
  "",
  "The platform fee for this engagement is 40%.",
  "</quote>",
  "",
  "Client short name: <code>[Short name]</code> and filled <code>Acme</code>.",
  "",
  "> <b>Heads up</b><br />Line two.<br />Line three.",
].join("\n");

const NEWSLETTER = [
  "Intro with a [link](https://example.com/a) and <i>emphasis</i>.",
  "",
  "### <b>Getting the data</b>",
  "",
  '<image source="https://files.example.com/a.png?X-Amz=1&b=2" />',
  "",
  '<image source="https://files.example.com/b.png">',
  "Notetaker's workspace settings: the default meetings database.",
  "</image>",
  "",
  "<columns>",
  '<column ratio="50">',
  "<p>",
  "The audio side of this is speaker diarisation. ",
  "</p>",
  "",
  "Back in January, Zach asked on X.",
  "</column>",
  '<column ratio="50">',
  '<unknown url="https://app.notion.com/p/42c9#42c9" alt="tweet" />',
  "</column>",
  "</columns>",
  "",
  '<embed source="https://x.com/someone/status/1">A tweet</embed>',
  "",
  "<p />",
  "",
  '<callout icon="💡" color="brown_bg">',
  "<i>Want meeting notes linked to your CRM? Part of our </i>[<i>Notion consulting</i>](https://example.com/n)<i> work.</i>",
  "</callout>",
  "",
  '<toggle heading="h2">',
  "Hidden heading",
  "",
  "Toggle body.",
  "</toggle>",
  "",
  'Meet <mention url="user://abc">Dennis</mention> on <date start="2026-12-10" start-time="09:00" />, see <mention url="https://app.notion.com/p/x">Page</mention>.',
  "",
  "[<b>workFlowers</b>](https://example.com) <br />160 Robinson Road<br />068914 Singapore",
  "",
  "```ts",
  "const html = '<b>keep</b> <image source=\"x\" />';",
  "```",
].join("\n");

// --- contract converter (agreement-send-for-signing) ------------------------
{
  const { mod } = await load("agreement-send-for-signing/workflow.ts", [
    "normalizeNotionMarkdownV2",
    "mapOutsideFences",
    "INLINE_CODE",
    "unfilledPlaceholders",
    "unwrapInlineCode",
    "notionMarkdownToContract",
  ]);
  const raw = mod.notionMarkdownToContract(ADDENDUM);
  check("unfilled placeholder found in <code>", mod.unfilledPlaceholders(raw), ["[Short name]"]);
  const body = mod.unwrapInlineCode(raw);
  has("bold header", body, "**Company Flow Pte. Ltd. (t/a workFlowers) · UEN 202442050M**");
  has("empty pipe header replaced by first row", body, "| **Addendum Reference** | AGR-26 |\n| --- | --- |\n| **Client fee (per SOW)** |");
  lacks("no empty pipe header", body, "|  |  |");
  has("escaped dollar kept", body, "S\\$10,000");
  has("HTML table -> pipe table", body, "| **Client introduced by** | Company |");
  has("nested list keeps nesting", body, "- take part in the D1 kick-off;\n  - nested sub-clause\n- build and test D2.");
  has("bold with trailing space", body, "**5 business days** of the Company");
  has("quote block -> blockquote", body, "> **Variation from standard terms**\n>\n> The platform fee for this engagement is 40%.");
  has("filled value printed plain", body, "filled Acme.");
  has("br-joined quote keeps the marker on every line", body, "> **Heads up**  \n> Line two.  \n> Line three.");
  for (const tag of ["<b>", "</b>", "<code>", "<quote>", "<table", "<td>"]) lacks("no v2 tags left", body, tag);
}

// --- email converter (notion-newsletter-to-buttondown) ----------------------
{
  const { mod } = await load("notion-newsletter-to-buttondown/workflow.ts", [
    "normalizeNotionMarkdownV2",
    "blockquoteLines",
    "notionMarkdownToEmail",
  ]);
  const out = mod.notionMarkdownToEmail(NEWSLETTER);
  has("italic", out, "*emphasis*");
  has("bold heading", out, "### **Getting the data**");
  has("bare image", out, "![](https://files.example.com/a.png?X-Amz=1&b=2)");
  has("captioned image + visible caption", out,
    "![Notetaker's workspace settings: the default meetings database.](https://files.example.com/b.png)\n\n*Notetaker's workspace settings: the default meetings database.*");
  has("column paragraph unwrapped", out, "The audio side of this is speaker diarisation.");
  has("second column paragraph", out, "Back in January, Zach asked on X.");
  has("embed -> link", out, "[A tweet](https://x.com/someone/status/1)");
  has("callout -> quote with italic link", out, "> 💡 *Want meeting notes linked to your CRM? Part of our* [*Notion consulting*](https://example.com/n) *work.*");
  has("toggle heading", out, "## Hidden heading\n\nToggle body.");
  has("user mention -> name", out, "Meet Dennis on 2026-12-10 09:00, see [Page](https://app.notion.com/p/x).");
  has("hard breaks", out, "[**workFlowers**](https://example.com)   \n160 Robinson Road  \n068914 Singapore");
  has("code fence untouched", out, "const html = '<b>keep</b> <image source=\"x\" />';");
  for (const tag of ["<column", "<p>", "<p />", "<unknown", "<image", "<i>", "<toggle", "<mention", "<date", "<embed"]) {
    lacks("no v2 tags left outside code", out.replace(/```[\s\S]*?```/g, ""), tag);
  }
}

console.log(`\n${count - failures}/${count} passed`);
if (failures) process.exit(1);
