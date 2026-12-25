// node --experimental-strip-types --test hold.test.mjs (Node >= 22.15; no install needed)
//
// Runs the three real handlers against in-memory Tables, to pin down when a
// Slack reply is held, asked about, released or dropped. All ids and numbers
// are made up.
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
const BUSINESS = "6580839785";
const LOGS = "01KGH12QJKABVJ5H5A3Z5A4NW4";
const CONTACTS = "01JKFHWQ82EFBHNP6XYD0M7JHK";
const HOUR = 3600000;

let tables, notes, whatsapp, prompts, seq, now, promptReply, failSend, waiters;
const tick = () => new Promise((r) => setImmediate(r));
Date.now = () => now;
globalThis.fakeSdk = {
  async listTableRecords({ table, keyMode, filters: [f] }) {
    await tick();
    if (keyMode === "ids") {
      // The live Table's duplicate column: written by name, it lands in f15.
      assert.deepEqual([table, f.fieldKey], [CONTACTS, "f2"]);
      return { data: tables[table].filter((r) => r.data["WhatsApp Phone Number ID"] === f.value)
        .map((r) => ({ id: r.id, data: { f15: r.data["Opt-Out Date"] ?? null, f17: null } })) };
    }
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
    tables[table] = tables[table].filter((r) => !records.includes(r.id));
  },
  async runAction(call) {
    await tick();
    const app = call.appKey ?? call.app;
    if (/slack/i.test(app)) {
      if (call.inputs.text) notes.push({ text: call.inputs.text, thread: call.inputs.thread_ts, channel: call.inputs.channel });
      return { data: [{ ts: "999.1", message: { ts: "999.1" } }] };
    }
    if (failSend?.(call.inputs)) throw new Error("Zapier refused the send");
    whatsapp.push(call.inputs);
    return { data: [{ messages: [{ id: `wamid.out${++seq}` }] }] };
  },
  async fetch(url, init) {
    await tick();
    prompts.push({ url, body: JSON.parse(init.body) });
    const r = promptReply ?? { status: 200, body: { messages: [{ id: `wamid.prompt${++seq}` }] } };
    return { ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.body) };
  },
};
const { default: outbound } = await import("./workflow.outbound.ts");
const { default: inbound } = await import("./workflow.inbound.ts");
const { default: status } = await import("./workflow.status.ts");
const { holdVerdict, mentionsTeam, isCancelCommand } = await import("./shared.ts");

// Short waits let other runs move on. The 7-day one parks the run until a test
// lets it go, as Zapier would. Step ids must be unique within a run.
const makeCtx = () => {
  const seen = new Set();
  const once = (name) => {
    assert.equal(seen.has(name), false, `duplicate step id ${name}`);
    seen.add(name);
  };
  return {
    step: (name, fn) => (once(name), fn()),
    wait: async (name, seconds) => {
      once(name);
      assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 31536000);
      if (seconds > 3600) return new Promise((r) => waiters.push(r));
      for (let i = 0; i < 40; i++) await tick();
    },
  };
};
const settle = async () => { for (let i = 0; i < 400; i++) await tick(); };
/** Start a run and leave it wherever it parks. */
const start = async (...runs) => {
  const all = runs.map((f) => f());
  all.forEach((p) => p.catch(() => {}));
  await settle();
  return all;
};
const slack = (text, ts, over = {}) => () =>
  outbound(makeCtx(), {
    ts, text, channel: { id: "C1", name: "whatsapp-someone" }, user: { id: "U1", name: "dennis" }, ...over,
  });
const customer = (over = {}) => () =>
  inbound(makeCtx(), {
    id: `wamid.in${++seq}`, from: PHONE, type: "text", text: { body: "hello" },
    timestamp: String(Math.floor(now / 1000)), display_phone_number: BUSINESS, contact_name: "Some One", ...over,
  });
const tap = (label) => customer({ type: "button", text: undefined, button: { text: label, payload: label } });

const holds = () => tables[LOGS].filter((r) => r.data["Hold For"]).map((r) => r.data["Hold Status"]);
const texts = () => whatsapp.map((i) => JSON.stringify(i));
const noted = (re) => notes.filter((n) => re.test(n.text));

test.beforeEach(() => {
  now = 1798000000000;
  tables = {
    [LOGS]: [{ id: "0", data: { "Message ID": "wamid.old", From: PHONE, To: BUSINESS, Created: new Date(now - 30 * HOUR).toISOString(), "Message Ts": "50.1", Body: "earlier" } }],
    [CONTACTS]: [{ id: "c1", data: {
      "WhatsApp Phone Number ID": PHONE, "Slack Channel ID": "C1", "Contact Name": "Some One", "Notion Page ID": "page",
    } }],
  };
  notes = []; whatsapp = []; prompts = []; waiters = [];
  seq = 0; promptReply = failSend = undefined;
});

test("window open: sent at once, nothing held", async () => {
  tables[LOGS][0].data.Created = new Date(now - HOUR).toISOString();
  await start(slack("hi there", "100.1"));
  assert.equal(whatsapp.length, 1);
  assert.equal(prompts.length, 0);
  assert.deepEqual(holds(), []);
});

test("window closed: held, asked once, noted in the message's thread", async () => {
  await start(slack("hi there", "100.1"));
  assert.equal(whatsapp.length, 0);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].body.to, PHONE);
  assert.equal(prompts[0].body.template.name, "continue_conversation");
  assert.deepEqual(holds(), ["held"]);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /On hold, not sent yet/);
  assert.equal(notes[0].thread, "100.1");
});

test("Yes releases it, once, and says so", async () => {
  await start(slack("hi <https://a.example|there>", "100.1"));
  await start(tap("Yes"));
  assert.equal(whatsapp.length, 1);
  assert.match(texts()[0], /hi /);
  assert.deepEqual(holds(), ["sent"]);
  assert.equal(noted(/^:white_check_mark: \*Sent/).length, 1);
  const sentRow = tables[LOGS].find((r) => r.data["Message Ts"] === "100.1" && /^hi /.test(r.data.Body));
  assert.ok(sentRow, "the released message is logged against the Slack message");
  await start(customer());
  assert.equal(whatsapp.length, 1);
});

test("a typed reply releases it too", async () => {
  await start(slack("hi there", "100.1"));
  await start(customer({ text: { body: "sure, what's up?" } }));
  assert.equal(whatsapp.length, 1);
});

test("Not now drops it", async () => {
  await start(slack("hi there", "100.1"));
  await start(tap("Not now"));
  assert.equal(whatsapp.length, 0);
  assert.deepEqual(holds(), ["declined"]);
  assert.equal(noted(/rather not continue/).length, 1);
});

test("an unknown button or a reaction leaves it held", async () => {
  await start(slack("hi there", "100.1"));
  await start(tap("Something else"));
  await start(customer({ type: "reaction", text: undefined, reaction: { emoji: "x" } }));
  assert.equal(whatsapp.length, 0);
  assert.deepEqual(holds(), ["held"]);
});

test("STOP drops it", async () => {
  await start(slack("hi there", "100.1"));
  await start(customer({ text: { body: "STOP" } }));
  assert.equal(whatsapp.filter((i) => /hi there/.test(JSON.stringify(i))).length, 0);
  assert.deepEqual(holds(), ["opted_out"]);
  now += 25 * HOUR;
  await start(slack("still there?", "101.1"));
  assert.equal(prompts.length, 1, "someone who said STOP is not asked again");
  assert.equal(noted(/^:warning: \*Not sent[^]*asked to stop receiving/).length, 1);
});

test("what an inbound message means for held replies", () => {
  const button = (payload) => ({ type: "button", button: { payload } });
  assert.equal(holdVerdict(button("Yes")), "release");
  assert.equal(holdVerdict(button("Not now")), "decline");
  assert.equal(holdVerdict(button("Learn more")), "ignore");
  assert.equal(holdVerdict({ type: "text", text: { body: "Not now." } }), "decline");
  assert.equal(holdVerdict({ type: "text", text: { body: "Not now, but Friday works" } }), "release");
  assert.equal(holdVerdict({ type: "image", image: {} }), "release");
});

test("several replies at once: one question, sent in the order typed", async () => {
  await start(slack("one", "100.1"), slack("two", "101.1"), slack("three", "102.1"));
  assert.equal(prompts.length, 1);
  assert.deepEqual(holds(), ["held", "held", "held"]);
  now += HOUR;
  await start(slack("four", "103.1"));
  assert.equal(prompts.length, 1, "an unanswered question is not repeated");
  await start(tap("Yes"));
  assert.deepEqual(texts().map((t) => t.match(/one|two|three|four/)[0]), ["one", "two", "three", "four"]);
});

test("two inbound messages at once: still sent only once", async () => {
  await start(slack("hi there", "100.1"));
  await start(tap("Yes"), customer());
  assert.equal(whatsapp.length, 1);
  assert.deepEqual(holds(), ["sent"]);
});

test("the customer writes in while the reply is being held: it goes straight out", async () => {
  await start(customer(), slack("hi there", "100.1"));
  assert.equal(prompts.length, 0);
  assert.equal(whatsapp.length, 1);
  assert.deepEqual(holds().filter((s) => s === "held"), []);
});

test("cancel in the thread stops it, and is never sent", async () => {
  await start(slack("hi there", "100.1"));
  await start(slack("Cancel", "104.1", { thread_ts: "100.1" }));
  assert.deepEqual(holds(), ["cancelled"]);
  assert.equal(noted(/Cancelled/).length, 1);
  await start(tap("Yes"));
  assert.equal(whatsapp.length, 0);
  await start(slack("cancel", "105.1", { thread_ts: "100.1" }));
  assert.equal(noted(/Nothing is on hold in this thread/).length, 1);
  assert.equal(whatsapp.length, 0);
});

test("cancel outside the thread cancels nothing and says where to type it", async () => {
  await start(slack("hi there", "100.1"));
  await start(slack("cancel", "104.1"));
  assert.deepEqual(holds(), ["held"]);
  assert.equal(noted(/Nothing was cancelled/).length, 1);
});

test("cancel with nothing on hold is an ordinary message", async () => {
  tables[LOGS][0].data.Created = new Date(now - HOUR).toISOString();
  await start(slack("cancel", "104.1"));
  assert.equal(whatsapp.length, 1);
  assert.equal(isCancelCommand("cancel the invoice"), false);
});

test("internal notes, opt-outs and +1 numbers are never held or asked", async () => {
  await start(slack("<@U2> can you look?", "100.1"));
  tables[CONTACTS][0].data["Opt-Out Date"] = "2026-01-01";
  await start(slack("hi", "101.1"));
  tables[CONTACTS][0].data["Opt-Out Date"] = null;
  tables[CONTACTS][0].data["WhatsApp Phone Number ID"] = "12025550100";
  await start(slack("hi", "102.1"));
  assert.equal(prompts.length + whatsapp.length, 0);
  assert.deepEqual(holds(), []);
  assert.equal(noted(/^:warning: \*Not sent/).length, 3);
  assert.equal(notes.some((n) => /:whatsapp:/.test(n.text)), false);
  for (const t of ["<!here> hi", "<!subteam^S1> hi"]) assert.equal(mentionsTeam(t), true);
  assert.equal(mentionsTeam("mail me <mailto:a@b.co|a@b.co>"), false);
});

test("WhatsApp refuses the question: dropped, with its reason", async () => {
  promptReply = { status: 400, body: { error: { message: "Template paused" } } };
  await start(slack("hi there", "100.1"));
  assert.deepEqual(holds(), ["failed"]);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /Template paused/);
  promptReply = undefined;
  await start(slack("hi again", "101.1"));
  assert.equal(prompts.length, 2, "a later reply may ask again");
});

test("the question fails to arrive: everything behind it is dropped", async () => {
  await start(slack("one", "100.1"), slack("two", "101.1"));
  const id = tables[LOGS].find((r) => r.data["Hold Prompt ID"]).data["Hold Prompt ID"];
  notes = [];
  await start(() => status(makeCtx(), {
    id, status: "failed", recipient_id: PHONE, display_phone_number: BUSINESS,
    timestamp: String(now / 1000), errors: [{ code: 131049, title: "Not delivered" }],
  }));
  assert.deepEqual(holds(), ["failed", "failed"]);
  assert.deepEqual(noted(/didn't deliver the message asking/).map((n) => n.thread), ["100.1", "101.1"]);
  assert.equal(noted(/This message was not delivered/).length, 0);
});

test("an ordinary failure while something is held doesn't touch the hold", async () => {
  await start(slack("hi there", "100.1"));
  await start(() => status(makeCtx(), {
    id: "wamid.other", status: "failed", recipient_id: PHONE, display_phone_number: BUSINESS,
    timestamp: String(now / 1000), errors: [{ title: "Nope" }],
  }));
  assert.deepEqual(holds(), ["held"]);
});

test("no answer in 7 days: dropped with a note, and never sent later", async () => {
  await start(slack("hi there", "100.1"));
  now += 7 * 24 * HOUR;
  waiters.forEach((r) => r());
  await settle();
  assert.deepEqual(holds(), ["expired"]);
  assert.equal(noted(/didn't reply within 7 days/).length, 1);
  await start(customer());
  assert.equal(whatsapp.length, 0);
});

test("a hold whose own timer was lost still expires on release", async () => {
  await start(slack("hi there", "100.1"));
  now += 8 * 24 * HOUR;
  await start(customer());
  assert.equal(whatsapp.length, 0);
  assert.deepEqual(holds(), ["expired"]);
});

test("one failed send doesn't strand the reply behind it", async () => {
  await start(slack("one", "100.1"), slack("two", "101.1"));
  failSend = (i) => /one/.test(JSON.stringify(i));
  await start(tap("Yes"));
  assert.deepEqual(holds(), ["failed", "sent"]);
  assert.deepEqual(noted(/Not everything on hold/).map((n) => n.thread), ["100.1"]);
});

test("a thread reply still quotes the customer's message, not the question", async () => {
  await start(slack("hi there", "100.1", { thread_ts: "50.1" }));
  await start(tap("Yes"));
  assert.match(texts()[0], /wamid\.old/);
  await start(slack("and this", "101.1", { thread_ts: "50.1" }));
  assert.match(texts()[1], /wamid\.old/);
});
