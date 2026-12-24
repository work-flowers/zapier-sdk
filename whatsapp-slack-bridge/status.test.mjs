// node --experimental-strip-types --test status.test.mjs (Node >= 22.15; no install needed)
//
// Runs the real whatsapp-message-status handler against an in-memory message
// log and contact Table, to pin down when it posts the "sent from the WhatsApp
// Business app" note. All ids and numbers are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const stub = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "@zapier/zapier-sdk") return stub("export const createZapierSdk = () => globalThis.fakeSdk;");
    if (spec === "@zapier/zapier-durable") return stub("export const defineDurable = (_name, run) => run;");
    return next(spec, ctx);
  },
});

const PHONE = "6500000001";
const LOGS = "01KGH12QJKABVJ5H5A3Z5A4NW4";
const CONTACTS = "01JKFHWQ82EFBHNP6XYD0M7JHK";

let tables, posts, seq, deletes, onWait;
const tick = () => new Promise((r) => setImmediate(r));
globalThis.fakeSdk = {
  async listTableRecords({ table, filters: [f] }) {
    await tick();
    return { data: tables[table].filter((r) => r.data[f.fieldKey] === f.value).map((r) => structuredClone(r)) };
  },
  async createTableRecords({ table, records }) {
    await tick();
    const made = records.map((r) => ({ id: String(++seq).padStart(6, "0"), data: { ...r.data } }));
    tables[table].push(...made);
    return { data: structuredClone(made) };
  },
  async updateTableRecords({ table, records }) {
    await tick();
    for (const u of records) Object.assign(tables[table].find((r) => r.id === u.id).data, u.data);
  },
  async deleteTableRecords({ table, records }) {
    await tick();
    deletes += records.length;
    tables[table] = tables[table].filter((r) => !records.includes(r.id));
  },
  async runAction({ inputs }) {
    posts.push(inputs);
    return { data: [{}] };
  },
};
const { default: run, messageOrigin, appMessageNote } = await import("./workflow.status.ts");

// Every run waiting at ctx.wait is released together, as concurrent runs would be.
const ctx = {
  step: (_name, fn) => fn(),
  wait: async () => {
    onWait?.();
    for (let i = 0; i < 20; i++) await tick();
  },
};
const send = (p) => run(ctx, p);

test.beforeEach(() => {
  tables = { [LOGS]: [], [CONTACTS]: [{ id: "c1", data: { "WhatsApp Phone Number ID": PHONE, "Slack Channel ID": "C1" } }] };
  posts = [];
  seq = deletes = 0;
  onWait = undefined;
});

const wamid = (to, inner) =>
  "wamid." +
  Buffer.concat([
    Buffer.from([0x1c, 0x18, to.length]), Buffer.from(to),
    Buffer.from([0x15, 0x14, 0, 0x11, 0x18, inner.length]), Buffer.from(inner), Buffer.from([0]),
  ]).toString("base64");
const APP_ID = wamid("SG.1000000000000001", "2A000000000000000001");
const API_ID = wamid(PHONE, "CE0000000000000001");
const base = { timestamp: "1798079444", recipient_id: PHONE, display_phone_number: "6580839785" };
const app = (status, over = {}) => ({ ...base, id: APP_ID, status, ...over });
const api = (status, over = {}) => ({ ...base, id: API_ID, status, pricing: { billable: false }, ...over });

test("origin needs both signals to agree", () => {
  assert.equal(messageOrigin(app("read")), "app");
  assert.equal(messageOrigin(api("read")), "api");
  assert.equal(messageOrigin(app("read", { pricing: {} })), "unclear");
  assert.equal(messageOrigin(api("read", { pricing: undefined })), "unclear");
  assert.equal(messageOrigin({ id: "wamid.%%%", status: "read" }), "unclear");
});

test("app: delivered, then read later: one note and one row, ending as read", async () => {
  assert.equal((await send(app("delivered"))).note, "posted");
  assert.equal((await send(app("read"))).note, undefined);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, "C1");
  assert.match(posts[0].text, /^:iphone: .*\nDelivered <!date\^1798079444\^/);
  assert.equal(tables[LOGS].length, 1);
  assert.equal(tables[LOGS][0].data.Status, "read");
});

test("app: concurrent updates, repeats included: still one note and one row", async () => {
  await Promise.all([send(app("delivered")), send(app("read")), send(app("delivered"))]);
  assert.equal(posts.length, 1);
  assert.equal(tables[LOGS].length, 1);
  assert.equal(tables[LOGS][0].data.Status, "read");
});

test("app: only read fires: the note says the send time is unknown", async () => {
  await send(app("read"));
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /\nRead <!date.*didn't say when it was sent/);
});

test("the note never names a sender and copes with no timestamp", () => {
  assert.equal(appMessageNote("delivered", null).includes("<!date"), false);
  assert.doesNotMatch(appMessageNote("read", 1), /Dennis|Peter/);
});

test("app: contact with no channel, or no contact: no note, still logged", async () => {
  tables[CONTACTS][0].data["Slack Channel ID"] = null;
  assert.match((await send(app("delivered"))).note, /no Slack channel/);
  tables[CONTACTS] = [];
  assert.match((await send(app("delivered", { id: wamid("SG.2", "2A2") }))).note, /no Slack channel/);
  assert.equal(posts.length, 0);
  assert.equal(tables[LOGS].length, 2);
});

test("API sends never get a note, logged by the bridge or not", async () => {
  for (const s of ["delivered", "delivered", "read"]) await send(api(s));
  assert.equal(posts.length, 0);
  assert.equal(tables[LOGS].length, 1);
  assert.equal(tables[LOGS][0].data.Status, "read");
});

test("an unclear message the bridge logs during the wait gets no note", async () => {
  onWait = () => Object.assign(tables[LOGS][0].data, { Body: "hello", "Message Ts": "1.2" });
  assert.match((await send(api("delivered", { pricing: undefined }))).note, /sent by the bridge/);
  assert.equal(posts.length, 0);
});

test("an unclear message nobody claims raises, after being logged", async () => {
  await assert.rejects(send(api("delivered", { pricing: undefined })), /can't tell whether/);
  assert.equal(posts.length, 0);
  assert.equal(tables[LOGS].length, 1);
});

test("failures alert exactly as before, whatever the id looks like", async () => {
  tables[LOGS].push({ id: "0", data: { "Message ID": API_ID, "Message Ts": "9.9", Status: "sent" } });
  await send(api("failed", { pricing: undefined, errors: [{ title: "Re-engagement message" }] }));
  assert.deepEqual(posts.map((p) => [p.channel, p.thread_ts]), [["C1", "9.9"], ["C08HDR2RJ6Q", undefined]]);
  posts = [];
  await send(app("failed", { errors: [{ title: "Nope" }] }));
  assert.deepEqual(posts.map((p) => p.channel), ["C08HDR2RJ6Q"]);
});
