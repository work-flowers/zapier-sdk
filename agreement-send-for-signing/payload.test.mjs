// Offline checks of payloadPage, which decides whether the button payload's
// properties can stand in for a paid GET /v1/pages/{id}. No Zapier calls, no
// credentials. Run with `npm test` from this directory.
//
// It copies workflow.ts into a temp dir with the two Zapier imports stubbed,
// then imports it with Node's built-in type stripping. The fixture is shaped
// like the real AGR-30 button payload of 2026-12-10 (trimmed to the
// properties readRow reads).
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
let src = readFileSync(join(here, "workflow.ts"), "utf8");
src = src
  .replace('import { createZapierSdk } from "@zapier/zapier-sdk";', "const createZapierSdk = (..._a: any[]) => ({} as any);")
  .replace('import { defineDurable } from "@zapier/zapier-durable";', "const defineDurable = (..._a: any[]) => null;");
src += "\nexport { payloadPage, readRow, extractPageId, normalizeInput };\n";
const dir = mkdtempSync(join(tmpdir(), "payload-test-"));
writeFileSync(join(dir, "h.ts"), src);
const { payloadPage, readRow, extractPageId, normalizeInput } = await import(pathToFileURL(join(dir, "h.ts")).href);
rmSync(dir, { recursive: true, force: true });

const rt=(t)=>[{type:"text",text:{content:t},plain_text:t}];
const props={
 "ID":{type:"unique_id",unique_id:{number:30,prefix:"AGR"}},
 "Status":{type:"status",status:{name:"Draft"}},
 "Signatory":{type:"relation",relation:[{id:"28e91b07-11ac-8163-b17c-d7b1802b5544"}]},
 "Consultant":{type:"people",people:[]},
 "Signer name":{type:"rollup",rollup:{type:"array",array:[{type:"title",title:rt("Dennis Chiuten")}]}},
 "Counterparty":{type:"rich_text",rich_text:rt("Dennis Chiuten")},
 "Signer email":{type:"rollup",rollup:{type:"array",array:[{type:"email",email:"dennis@work.flowers"}]}},
 "Document type":{type:"select",select:{name:"Resolution"}},
 "Agreement Name":{type:"title",title:rt("Written Resolutions")},
 "Override email":{type:"email",email:null},
 "Parent agreement":{type:"relation",relation:[]},
 "eSignatures contract":{type:"url",url:null},
};
const id="43091b07-11ac-8135-828a-cba1ddccc293";
const mk=(p)=>({data:{id,object:"page",parent:{type:"data_source_id",data_source_id:"42491b07-11ac-8198-b685-000bf23f6e17"},properties:p},source:{type:"automation"},querystring:{}});
let ok=0,fail=0;const check=(n,c)=>{c?ok++:fail++;console.log((c?"ok ":"FAIL ")+n)};
const full=mk(props);
const pg=payloadPage(normalizeInput(JSON.stringify(full)), extractPageId(full));
check("full payload used", !!pg);
const snap=readRow(pg);
check("snapshot from payload", snap.title==="Resolution – Dennis Chiuten (AGR-30)" && snap.signer.email==="dennis@work.flowers" && snap.dataSourceId==="42491b07-11ac-8198-b685-000bf23f6e17" && snap.missing.length===0);
console.log(JSON.stringify(snap));
for (const k of Object.keys(props)) { const p={...props}; delete p[k]; check(`missing "${k}" falls back`, payloadPage(mk(p), id)===null); }
check("bare id falls back", payloadPage(normalizeInput(id), extractPageId(id))===null);
check("{pageId} falls back", payloadPage({pageId:id}, id)===null);
check("other page id falls back", payloadPage(mk(props), "00000000-0000-0000-0000-000000000001")===null);
const np=mk(props); delete np.data.parent.data_source_id; check("no parent ds falls back", payloadPage(np,id)===null);
const ndash=mk(props); ndash.data.id=id.replace(/-/g,""); check("undashed id accepted", !!payloadPage(ndash,id));
console.log(`${ok}/${ok+fail} passed`); process.exit(fail?1:0);
