// Offline assertions over the real merge-decision code in workflow.ts — no Zapier
// calls, no credentials. Run with `npm test` from this directory.
//
// workflow.ts can't be imported directly (createZapierSdk() and defineDurable()
// run at module load), so this harness stubs those two imports, appends a test
// export, strips the types with the local tsc, and imports the emitted JS.
import { readFileSync, writeFileSync, unlinkSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

const dir = dirname(fileURLToPath(import.meta.url));
let src = readFileSync(join(dir, "workflow.ts"), "utf8");

src = src
  .replace(
    'import { defineDurable } from "@zapier/zapier-durable";',
    "const defineDurable = (name: string, fn: unknown) => ({ name, fn });",
  )
  .replace(
    'import { createZapierSdk } from "@zapier/zapier-sdk";',
    // Tests may install a fake Notion as globalThis.__fetch; otherwise no network.
    "const createZapierSdk = () => ({ fetch: async (...a: unknown[]): Promise<any> => { const f = (globalThis as any).__fetch; if (!f) throw new Error('no network in tests'); return f(...a); } });",
  );
if (src.includes("@zapier/")) throw new Error("unstubbed @zapier import left in source");
src += "\nexport const __test = { corroborate, archiveBlocker, isAlreadyTrashed, secondaryWithSourcePrimary, planMerge, isEntryLimitError, reverseOf, writeOverflow };\n";

const tmpTs = join(dir, ".corroborate-under-test.ts");
const outDir = join(dir, ".corroborate-under-test-out");
writeFileSync(tmpTs, src);
let mod;
try {
  execFileSync(
    "npx",
    ["tsc", tmpTs, "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler",
     "--skipLibCheck", "--noCheck", "--outDir", outDir],
    { cwd: dir, stdio: "inherit" },
  );
  mod = await import(pathToFileURL(join(outDir, ".corroborate-under-test.js")));
} finally {
  unlinkSync(tmpTs);
  rmSync(outDir, { recursive: true, force: true });
}
const { corroborate, archiveBlocker, isAlreadyTrashed, secondaryWithSourcePrimary, planMerge, isEntryLimitError, reverseOf, writeOverflow } = mod.__test;

let failures = 0;
let count = 0;
function check(name, actual, expected) {
  count++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`ok ${count} - ${name}`);
  } else {
    failures++;
    console.error(`NOT OK ${count} - ${name}\n  expected ${e}\n  got      ${a}`);
  }
}

// --- page fixtures, shaped like a Notion page read ------------------------------
const rt = (s) => [{ plain_text: s }];
const page = (props) => ({ id: "x", gone: false, createdTime: null, properties: props });
const contact = ({ name, first, last, email, secondary, linkedin, note, company } = {}) =>
  page({
    Name: { type: "title", title: name ? rt(name) : [] },
    "First Name": { type: "rich_text", rich_text: first ? rt(first) : [] },
    "Last Name": { type: "rich_text", rich_text: last ? rt(last) : [] },
    "Primary Email": { type: "email", email: email ?? null },
    "Secondary Email": { type: "multi_select", multi_select: (secondary ?? []).map((n) => ({ name: n })) },
    Linkedin: { type: "url", url: linkedin ?? null },
    Note: { type: "rich_text", rich_text: note ? rt(note) : [] },
    Company: { type: "rollup", rollup: { type: "array", array: company ? [{ type: "title", title: rt(company) }] : [] } },
    "Duplicate of": { type: "relation", relation: [] },
    Mailing: { type: "checkbox", checkbox: false },
  });

// --- a person set Duplicate of: merge unless the records contradict it ----------
check("different LinkedIn profiles are a hard decline",
  corroborate(
    contact({ name: "Lionel Sim", linkedin: "https://linkedin.com/in/lionel-sim" }),
    contact({ name: "Sachin Kolekar", linkedin: "https://linkedin.com/in/sachin-k" })).merge,
  false);

check("a LinkedIn conflict declines even when the names are equivalent",
  corroborate(
    contact({ name: "Grace Tang", linkedin: "https://linkedin.com/in/grace-tang-1" }),
    contact({ name: "Tang Grace", linkedin: "https://linkedin.com/in/grace-tang-2" })).merge,
  false);

check("equivalent names merge",
  corroborate(contact({ name: "Sim Lionel" }), contact({ name: "Lionel Sim" })).merge,
  true);

check("same LinkedIn profile merges",
  corroborate(contact({ name: "A B", linkedin: "https://www.linkedin.com/in/marcuscheu/" }),
              contact({ name: "C D", linkedin: "http://linkedin.com/in/marcuscheu" })).merge,
  true);

check("different names, no LinkedIn conflict: the person's call stands (Anna Gibaeva, 2026-10-21)",
  corroborate(
    contact({ name: "annag579 Gibeva", email: "annagibaeva05@gmail.com" }),
    contact({ name: "Anna Gibaeva", email: "anna.gibaeva@effem.com", linkedin: "https://www.linkedin.com/in/annagibaeva" })).merge,
  true);

check("LinkedIn on one side only is not a conflict",
  corroborate(contact({ name: "Ustaz Syakir" }),
              contact({ name: "Syakir Samsaimon", linkedin: "https://linkedin.com/in/syakir" })).merge,
  true);

check("the reason says a person decided when the names differ",
  corroborate(contact({ name: "New Contact" }), contact({ name: "Alasdair Bell" })).reason.startsWith("set by a person"),
  true);

// --- the source's Primary Email survives the merge ------------------------------
check("source Primary becomes a Secondary on the target",
  secondaryWithSourcePrimary("annagibaeva05@gmail.com", "anna.gibaeva@effem.com", []),
  [{ name: "annagibaeva05@gmail.com" }]);
check("existing Secondary options are kept, the new one appended",
  secondaryWithSourcePrimary("b@x.com", "a@x.com", [{ name: "c@x.com" }]),
  [{ name: "c@x.com" }, { name: "b@x.com" }]);
check("no change when the target already has it as Primary (any case)",
  secondaryWithSourcePrimary("A@X.com", "a@x.com", []), null);
check("no change when the target already has it as Secondary (any case)",
  secondaryWithSourcePrimary("B@x.com", "a@x.com", [{ name: "b@X.com" }]), null);
check("no change when the target Primary is empty (the fill rule copies it there)",
  secondaryWithSourcePrimary("b@x.com", null, []), null);
check("no change when the source has no Primary",
  secondaryWithSourcePrimary(null, "a@x.com", []), null);

{
  const src = contact({ name: "annag579 Gibeva", email: "annagibaeva05@gmail.com", secondary: ["old@x.com"] });
  const tgt = contact({ name: "Anna Gibaeva", email: "anna.gibaeva@effem.com", secondary: ["t@x.com"] });
  const plan = await planMerge(src, tgt);
  check("planMerge unions Secondary Email and adds the source Primary (Anna Gibaeva, 2026-10-21)",
    plan.patch["Secondary Email"],
    { multi_select: [{ name: "t@x.com" }, { name: "old@x.com" }, { name: "annagibaeva05@gmail.com" }] });
  check("planMerge never overwrites the target's Primary Email",
    plan.patch["Primary Email"], undefined);
}

// --- one-person properties (Notion API 2026-12-01) -----------------------------
{
  const people = (...ids) => ({ type: "people", people: ids.map((id) => ({ object: "user", id })) });
  const ALICE = "00000000-0000-4000-8000-00000000000a";
  const BOB = "00000000-0000-4000-8000-00000000000b";
  const withPeople = (c, props) => ({ ...c, properties: { ...c.properties, ...props } });

  let plan = await planMerge(
    withPeople(contact({ name: "A" }), { Owner: people(BOB), "Comment Access": people(BOB) }),
    withPeople(contact({ name: "A" }), { Owner: people(ALICE), "Comment Access": people(ALICE) }));
  check("a one-person Owner on the target is kept, never unioned past one",
    plan.patch.Owner, undefined);
  check("...and says why it was skipped",
    plan.skipped.some((s) => s.property === "Owner" && /one-person/.test(s.why)), true);
  check("an unlimited people property is still a union",
    plan.patch["Comment Access"], { people: [{ id: ALICE }, { id: BOB }] });

  plan = await planMerge(
    withPeople(contact({ name: "A" }), { Owner: people(BOB, ALICE) }),
    withPeople(contact({ name: "A" }), { Owner: people() }));
  check("an empty one-person Owner takes only the source's first person",
    plan.patch.Owner, { people: [{ id: BOB }] });

  check("every people array in a patch has at most one entry for a one-person property",
    Object.entries(plan.patch).every(([k, v]) => k !== "Owner" || v.people.length <= 1), true);

  check("a 400 validation_error with a multi-person patch points at ONE_ENTRY_PROPERTIES; others don't",
    [
      isEntryLimitError('Notion 400 patching x: {"code":"validation_error"}', { X: { people: [{ id: "a" }, { id: "b" }] } }),
      isEntryLimitError('Notion 400 patching x: {"code":"validation_error"}', { X: { people: [{ id: "a" }] } }),
      isEntryLimitError('Notion 404 patching x: {"code":"object_not_found"}', { X: { people: [{ id: "a" }, { id: "b" }] } }),
    ],
    [true, false, false]);
}

// --- relation limits ------------------------------------------------------------
{
  const relation = (...ids) => ({ type: "relation", relation: ids.map((id) => ({ id })) });
  const targetIds = Array.from({ length: 100 }, (_, i) => `meeting-${i}`);
  const baseSource = contact({ name: "A" });
  const baseTarget = contact({ name: "A" });
  const plan = await planMerge(
    { ...baseSource, properties: { ...baseSource.properties, "Meeting Notes": relation("meeting-new", "meeting-3") } },
    { ...baseTarget, id: "target", properties: { ...baseTarget.properties, "Meeting Notes": relation(...targetIds) } },
  );
  check("an over-limit relation union is never sent in the PATCH",
    plan.patch["Meeting Notes"], undefined);
  check("it is queued to be linked from the related side, with only the missing ids",
    plan.overflow, [{ property: "Meeting Notes", targetCount: 100, additions: ["meeting-new"] }]);

  const under = await planMerge(
    { ...baseSource, properties: { ...baseSource.properties, "Meeting Notes": relation("meeting-new") } },
    { ...baseTarget, properties: { ...baseTarget.properties, "Meeting Notes": relation("meeting-0") } },
  );
  check("a union within the limit is still one PATCH",
    [under.patch["Meeting Notes"], under.overflow],
    [{ relation: [{ id: "meeting-0" }, { id: "meeting-new" }] }, []]);

  const oneEntry = await planMerge(
    { ...baseSource, properties: { ...baseSource.properties, "Contact Form": relation("form-s") } },
    { ...baseTarget, properties: { ...baseTarget.properties, "Contact Form": relation("form-t") } },
  );
  check("a one-entry relation keeps the target's own",
    [oneEntry.patch["Contact Form"], oneEntry.skipped.some((x) => x.property === "Contact Form")], [undefined, true]);
  const oneEmpty = await planMerge(
    { ...baseSource, properties: { ...baseSource.properties, "Contact Form": relation("form-s") } },
    { ...baseTarget, properties: { ...baseTarget.properties, "Contact Form": relation() } },
  );
  check("a one-entry relation fills an empty target with one entry",
    oneEmpty.patch["Contact Form"], { relation: [{ id: "form-s" }] });

  check("reverseOf: a two-way relation names its synced property",
    reverseOf({ type: "relation", relation: { type: "dual_property", data_source_id: "m", dual_property: { synced_property_name: "Contacts", synced_property_id: "x" } } }),
    { reverse: "Contacts", why: null });
  check("reverseOf: a one-way relation cannot be written from the other side",
    reverseOf({ type: "relation", relation: { type: "single_property", data_source_id: "m", single_property: {} } }).reverse,
    null);
}

// --- writing an overflow from the related side, against a fake Notion -----------
{
  const json = (status, body) => ({ status, ok: status < 300, json: async () => body, text: async () => JSON.stringify(body) });
  const meetingPage = (id, contacts, extra = {}) => ({
    object: "page", id, in_trash: false,
    properties: { Contacts: { id: "RHZs", type: "relation", relation: contacts.map((c) => ({ id: c })), has_more: false } },
    ...extra,
  });
  const pages = {
    m1: meetingPage("m1", ["source"]),
    m2: meetingPage("m2", ["source", "target"]), // already linked (a retried step)
    m3: meetingPage("m3", ["source"], { in_trash: true }),
  };
  const patches = [];
  globalThis.__fetch = async (url, init = {}) => {
    if (url.includes("/data_sources/")) {
      return json(200, { properties: {
        "Meeting Notes": { type: "relation", relation: { type: "dual_property", dual_property: { synced_property_name: "Contacts" } } },
        Memories: { type: "relation", relation: { type: "single_property", single_property: {} } },
      } });
    }
    const id = url.split("/pages/")[1];
    if (init.method === "PATCH") { patches.push([id, JSON.parse(init.body)]); return json(200, {}); }
    return pages[id] ? json(200, pages[id]) : json(404, {});
  };
  const ctx = { step: async (_name, fn) => fn() };
  const out = await writeOverflow(ctx, [
    { property: "Meeting Notes", targetCount: 100, additions: ["m1", "m2", "m3"] },
    { property: "Memories", targetCount: 100, additions: ["x1"] },
  ], "target");
  delete globalThis.__fetch;

  check("the reverse write is a union: the related page keeps its own links",
    patches, [["m1", { properties: { Contacts: { relation: [{ id: "source" }, { id: "target" }] } } }]]);
  check("linked and already-linked pages both count as copied",
    out.copied.map((c) => [c.property, /\+2 link/.test(c.how)]), [["Meeting Notes", true]]);
  check("a page that could not be linked, and a one-way relation, are reported as incomplete",
    out.incomplete.map((x) => x.property), ["Meeting Notes", "Memories"]);
  check("an incomplete overflow blocks the trash",
    archiveBlocker({ hasContent: false, sourceOlder: false, mergeIncomplete: `${out.incomplete[0].property}: ${out.incomplete[0].why}` }) !== null, true);
}

// --- archiving the merged source -----------------------------------------------
check("a newer source with no page content is trashed",
  archiveBlocker({ hasContent: false, sourceOlder: false }), null);
check("page content blocks the trash (content is not merged)",
  archiveBlocker({ hasContent: true, sourceOlder: false }) !== null, true);
check("an unreadable content check blocks the trash",
  archiveBlocker({ hasContent: null, sourceOlder: false }) !== null, true);
check("an older source blocks the trash (Duplicate of may point the wrong way)",
  archiveBlocker({ hasContent: false, sourceOlder: true }) !== null, true);
check("an older source with its content read skipped is blocked, and says why",
  archiveBlocker({ hasContent: "not-checked", sourceOlder: true }), "it is OLDER than the record it was merged into, so check the survivor is the one you want");
check("an incomplete over-limit relation merge blocks the trash",
  archiveBlocker({ hasContent: false, sourceOlder: false, mergeIncomplete: "Meeting Notes was not copied" }) !== null, true);
check("Notion's already-archived 400 reads as success; nothing else does",
  [
    isAlreadyTrashed(400, '{"message":"Can\'t edit block that is archived. You must unarchive the block before editing."}'),
    isAlreadyTrashed(400, '{"message":"body failed validation"}'),
    isAlreadyTrashed(404, "archived"),
    isAlreadyTrashed(500, "archived"),
  ],
  [true, false, false, false]);

// --- the reverse-link cap ------------------------------------------------------
{
  let calls = 0;
  globalThis.__fetch = async () => { calls++; throw new Error("should not be called"); };
  const ctx = { step: async (_name, fn) => fn() };
  const many = Array.from({ length: 11 }, (_, i) => `m${i}`);
  const out = await writeOverflow(ctx, [{ property: "Meeting Notes", targetCount: 150, additions: many }], "target");
  delete globalThis.__fetch;
  check("over the link cap, no Notion call is made (no tasks spent)", calls, 0);
  check("...and the property is reported incomplete, which keeps the source",
    [out.copied.length, out.incomplete.map((x) => x.property), /cap/.test(out.incomplete[0]?.why ?? "")],
    [0, ["Meeting Notes"], true]);
}

// -------------------------------------------------------------------------------
if (failures > 0) {
  console.error(`\n${failures}/${count} assertions FAILED`);
  process.exit(1);
}
console.log(`\nall ${count} assertions passed`);
