// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/partnerstack-to-xero
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

// --- Bindings --------------------------------------------------------------
// `xero_wf` is the work.flowers Xero connection, never a Knoxx one.
// `partnerstack` is an API by Zapier connection holding the partner API key.
const XERO_CONNECTION = "xero_wf";
const XERO_TENANT = "62699a8c-3351-40e8-9265-bdca5e037b03";
const XERO_API = "https://api.xero.com/api.xro/2.0";
const PARTNERSTACK_CONNECTION = "partnerstack";
const PARTNERSTACK_REWARDS_URL = "https://api.partnerstack.com/api/v2/rewards?limit=250";

/** "PartnerStack USD": a manual Xero bank account (no feed), opened at zero. */
const PARTNERSTACK_BANK_ACCOUNT_ID = "aa4d9c2b-b1d7-4347-bd4e-21b4791e7802";
const INCOME_ACCOUNT = "460"; // Affiliate / Referral Income
const FEE_ACCOUNT = "404"; // Bank Fees
const FEE_CONTACT_ID = "29ac5e47-dd2d-40f3-aff2-3e2f30cdf2ab"; // Partnerstack

/** 2027-01-01 00:00 Singapore. Everything before it was booked by hand, so
 *  nothing dated earlier may ever be recorded here, even if a poll replays it. */
export const CUTOVER_MS = 1798732800000;

/** "PartnerStack Entries Recorded" Zapier Table: one row per reward or
 *  withdrawal recorded, keyed on PartnerStack's own key. No task cost. */
const LEDGER_TABLE = "01MB5XME5TR4QRR03DYCQK269X";

/** Programs whose rewards are income in their own right, by PartnerStack
 *  company key. Any other program throws, so someone decides how to book it. */
const INCOME_PROGRAMS: Record<string, { name: string; contactId: string }> = {
  co_F3ykHPjXYLjrOd: { name: "Notion", contactId: "aff36f3e-ab8b-4277-ae8e-6317c761a331" }, // Notion Labs, Inc.
};
/** Setup Sessions are invoiced in Xero, so their income is already booked. */
const SETUP_SESSIONS_PROGRAM = "co_nGPWJluChgP4Ty";

/** A withdrawal's fee is its reward batch's total minus the amount sent.
 *  Seen so far: 1.00 and 3.50. A bigger gap means the batch is the wrong one. */
const MAX_FEE_CENTS = 500;
/** The rewards may get their batch number a little after the money is sent. */
const MAX_BATCH_CHECKS = 5;
const BATCH_RECHECK_SECONDS = 21600;

// --- Pure helpers ----------------------------------------------------------
export function normalizeInput(rawInput: unknown): unknown {
  let v: unknown = rawInput;
  for (let i = 0; i < 4 && typeof v === "string"; i++) {
    const t = v.trim();
    if (t[0] !== "{" && t[0] !== "[" && t[0] !== '"') break;
    try {
      v = JSON.parse(t);
    } catch {
      break;
    }
  }
  return v;
}

/** A ping carries no value anywhere. Decided by values, never key names. */
export function isEmptyPing(raw: unknown): boolean {
  const v = normalizeInput(raw);
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.every(isEmptyPing);
  if (typeof v === "object") return Object.values(v as object).every(isEmptyPing);
  return false;
}

/** Epoch ms -> YYYY-MM-DD in Singapore, with no `Date` (determinism guard). */
export function orgDateFromEpochMs(ms: number): string {
  const z = Math.floor((ms + 8 * 3600000) / 86400000) + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** An integer, or null when absent. Never coerces a blank to 0. */
function int(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

export interface Entry {
  kind: "reward" | "payout";
  key: string;
  cents: number;
  atMs: number;
  programKey: string;
  programName: string;
  failed: boolean;
}

/** Reads one poll item (the shapes are set by the filters in zap.json). */
export function parseItem(raw: unknown): { entry: Entry } | { error: string } {
  const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const kind = m.kind;
  const key = typeof m.key === "string" ? m.key.trim() : "";
  const cents = int(m.amount);
  const atMs = int(kind === "payout" ? m.sent_at : m.payment_date);
  const problems: string[] = [];
  if (kind !== "reward" && kind !== "payout") problems.push(`kind is ${JSON.stringify(kind)}`);
  if (!key) problems.push("no key");
  if (cents === null || cents <= 0) problems.push(`amount ${JSON.stringify(m.amount)} is not a positive number of cents`);
  if (m.currency !== "USD") problems.push(`currency is ${JSON.stringify(m.currency)}, not USD`);
  if (atMs === null) problems.push(kind === "payout" ? "no sent_at" : "no payment_date");
  if (kind === "reward" && m.reward_status !== "paid") problems.push(`reward_status is ${JSON.stringify(m.reward_status)}, not paid`);
  if (problems.length > 0) return { error: `PartnerStack item ${key || "(no key)"} could not be read: ${problems.join("; ")}` };
  return {
    entry: {
      kind,
      key,
      cents: cents as number,
      atMs: atMs as number,
      programKey: String(m.program_key ?? ""),
      programName: String(m.program_name ?? ""),
      failed: m.failed === true || m.failed === "true",
    },
  };
}

export interface Reward {
  amount: number;
  payment_date: number | null;
  payout_id: number | string | null;
}

/**
 * Which reward batch a withdrawal paid out, and so its fee. PartnerStack
 * never links the two. The batch is the one whose total is 0 to MAX_FEE_CENTS
 * above the amount sent, paid before the money left, and not already used by
 * an earlier withdrawal. Two equal batches (say, three rewards two months
 * running) give the same fee, so the older is taken. Different fees throw.
 */
export function findBatch(
  rewards: Reward[],
  payout: { cents: number; atMs: number },
  usedBatches: string[],
  cutoverMs = CUTOVER_MS,
): { batch: string; feeCents: number } | { none: string } | { ambiguous: string } {
  const batches = new Map<string, { total: number; last: number }>();
  for (const r of rewards) {
    if (r.payout_id === null || r.payout_id === undefined || r.payment_date === null || !(r.amount > 0)) continue;
    if (r.payment_date < cutoverMs) continue;
    const id = String(r.payout_id);
    const b = batches.get(id) ?? { total: 0, last: 0 };
    batches.set(id, { total: b.total + r.amount, last: Math.max(b.last, r.payment_date) });
  }
  const fits = [...batches]
    .filter(([id]) => !usedBatches.includes(id))
    .map(([id, b]) => ({ id, fee: b.total - payout.cents, last: b.last }))
    .filter((b) => b.fee >= 0 && b.fee <= MAX_FEE_CENTS && b.last <= payout.atMs)
    .sort((a, b) => a.last - b.last);
  if (fits.length === 0) return { none: "no unused reward batch is within 5.00 USD of it" };
  if (new Set(fits.map((f) => f.fee)).size > 1) {
    return { ambiguous: `reward batches ${fits.map((f) => f.id).join(", ")} all fit but give different fees` };
  }
  return { batch: fits[0].id, feeCents: fits[0].fee };
}

function xeroBody(res: any): any {
  const first = Array.isArray(res?.data) ? res.data[0] : Array.isArray(res) ? res[0] : (res?.data ?? res);
  const body = first?.response?.body ?? first?.body;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body ?? null;
}

/** Inputs for PUT /BankTransactions. The `sdk.runAction` itself stays inline in
 *  each step: the publish-time analyzer needs to see its app and action keys. */
export function bankTransactionInputs(tx: {
  type: "RECEIVE" | "SPEND";
  key: string;
  contactId: string;
  date: string;
  cents: number;
  account: string;
  taxType: string;
  description: string;
}): Record<string, unknown> {
  return {
    method: "PUT",
    url: `${XERO_API}/BankTransactions`,
    fail_on_errors: true,
    headers: {
      "Xero-Tenant-Id": XERO_TENANT,
      Accept: "application/json",
      "Content-Type": "application/json",
      // A retried step that already landed gets the first response back.
      "Idempotency-Key": `partnerstack-${tx.key}`,
    },
    body: JSON.stringify({
      BankTransactions: [
        {
          Type: tx.type,
          Status: "AUTHORISED",
          Contact: { ContactID: tx.contactId },
          BankAccount: { AccountID: PARTNERSTACK_BANK_ACCOUNT_ID },
          Date: tx.date,
          Reference: `PartnerStack ${tx.key}`,
          LineAmountTypes: "Inclusive",
          IsReconciled: false,
          LineItems: [
            {
              Description: tx.description,
              Quantity: 1,
              UnitAmount: tx.cents / 100,
              AccountCode: tx.account,
              TaxType: tx.taxType,
            },
          ],
        },
      ],
    }),
  };
}

function transactionId(res: unknown): string {
  const body = xeroBody(res);
  const id = body?.BankTransactions?.[0]?.BankTransactionID;
  if (!id) throw new Error(`Xero returned no BankTransactionID: ${JSON.stringify(body)?.slice(0, 500)}`);
  return id as string;
}

/** Look for the withdrawal's batch, rechecking every six hours. 1 task a check.
 *  Step ids carry the check number, so they are built here: the publish-time
 *  analyzer wants literal ids in the workflow body. */
async function waitForBatch(
  ctx: any,
  payout: Entry,
  usedBatches: string[],
): Promise<{ batch: string; feeCents: number }> {
  let last = "";
  for (let i = 0; i < MAX_BATCH_CHECKS; i++) {
    const rewards = await ctx.step(`read-rewards-${i}`, async () => {
      const res = await sdk.fetch(PARTNERSTACK_REWARDS_URL, { connection: PARTNERSTACK_CONNECTION, method: "GET" });
      if (!res.ok) throw new Error(`PartnerStack rewards: HTTP ${res.status}`);
      const body: any = await res.json();
      if (!Array.isArray(body?.data?.items)) throw new Error("PartnerStack rewards: no data.items in the response");
      // Newest first, 250 a page: years of rewards at the current volume.
      return body.data.items.map((r: any) => ({
        amount: r.amount,
        payment_date: r.payment_date,
        payout_id: r.payout_id,
      })) as Reward[];
    });
    const found = findBatch(rewards, payout, usedBatches);
    if ("batch" in found) return found;
    if ("ambiguous" in found) {
      throw new Error(`PartnerStack withdrawal ${payout.key}: ${found.ambiguous}. Record its fee by hand in Xero.`);
    }
    last = found.none;
    if (i < MAX_BATCH_CHECKS - 1) {
      console.log(`check ${i + 1}: ${last}; checking again in six hours`);
      await ctx.wait(`wait-for-batch-${i}`, BATCH_RECHECK_SECONDS);
    }
  }
  throw new Error(
    `PartnerStack withdrawal ${payout.key}: ${last} after ${MAX_BATCH_CHECKS} checks. Record its fee by hand in Xero.`,
  );
}

// --- Workflow ----------------------------------------------------------------
const workflow = defineDurable("partnerstack-to-xero", async (ctx, rawInput: unknown) => {
  const payload = normalizeInput(rawInput);
  if (isEmptyPing(payload)) {
    console.log("skipping: empty payload (manual test or ping)");
    return { skipped: "empty-payload" };
  }

  // 1. Read the item (free).
  const parsed = parseItem(payload);
  if ("error" in parsed) throw new Error(parsed.error);
  const entry = parsed.entry;
  const date = orgDateFromEpochMs(entry.atMs);
  if (entry.atMs < CUTOVER_MS) {
    console.log(`skipping: ${entry.kind} ${entry.key} dated ${date} is before the 2027-01-01 cutover`);
    return { skipped: "before-cutover", key: entry.key };
  }
  if (entry.failed) {
    throw new Error(
      `PartnerStack withdrawal ${entry.key} was sent on ${date} but has since failed. ` +
        `If its fee is in PartnerStack USD in Xero, check whether PartnerStack gave it back.`,
    );
  }

  // 2. Already recorded? (free)
  const seen = await ctx.step("find-recorded-entry", async () =>
    sdk.listTableRecords({
      table: LEDGER_TABLE,
      keyMode: "names",
      filters: [{ fieldKey: "PartnerStack Key", operator: "exact", value: entry.key }],
      pageSize: 1,
    }),
  );
  if ((seen as any)?.data?.[0]) {
    console.log(`${entry.kind} ${entry.key} already recorded`);
    return { skipped: "already-recorded", key: entry.key };
  }

  let xeroRecord: string;
  let batch = "";
  let recordedCents = entry.cents;

  if (entry.kind === "reward") {
    // 3a. A reward became payable: income, except where an invoice has it.
    if (entry.programKey === SETUP_SESSIONS_PROGRAM) {
      throw new Error(
        `PartnerStack paid a Setup Sessions reward (${entry.key}, ${date}). Its income is on an invoice, so nothing ` +
          `was booked. Record a payment on that Notion Labs invoice from PartnerStack USD in Xero.`,
      );
    }
    const program = INCOME_PROGRAMS[entry.programKey];
    if (!program) {
      throw new Error(
        `PartnerStack reward ${entry.key} is from "${entry.programName}" (${entry.programKey}), which has no Xero contact. ` +
          `Add it to INCOME_PROGRAMS in workflow.ts, then re-run.`,
      );
    }
    xeroRecord = await ctx.step("record-reward", async () => {
      const res = await sdk.runAction({
        appKey: "XeroCLIAPI",
        actionType: "write",
        actionKey: "_zap_raw_request",
        connection: XERO_CONNECTION,
        inputs: bankTransactionInputs({
          type: "RECEIVE",
          key: entry.key,
          contactId: program.contactId,
          date,
          cents: entry.cents,
          account: INCOME_ACCOUNT,
          taxType: "NONE",
          description: `${program.name} referral reward via PartnerStack`,
        }),
      });
      return transactionId(res);
    });
  } else {
    // 3b. A withdrawal was sent: only its fee is recorded. The money itself is
    //     a transfer, made when the Wise USD feed line is reconciled.
    const used = await ctx.step("list-used-batches", async () => {
      const res = await sdk.listTableRecords({
        table: LEDGER_TABLE,
        keyMode: "names",
        filters: [{ fieldKey: "Kind", operator: "exact", value: "payout" }],
        pageSize: 100,
      });
      return ((res as any)?.data ?? []).map((r: any) => String(r?.data?.["Payout Batch"] ?? "")).filter(Boolean) as string[];
    });
    const found = await waitForBatch(ctx, entry, used);
    batch = found.batch;
    recordedCents = found.feeCents;
    if (found.feeCents === 0) {
      xeroRecord = "no fee";
    } else {
      xeroRecord = await ctx.step("record-fee", async () => {
        const res = await sdk.runAction({
          appKey: "XeroCLIAPI",
          actionType: "write",
          actionKey: "_zap_raw_request",
          connection: XERO_CONNECTION,
          inputs: bankTransactionInputs({
            type: "SPEND",
            key: entry.key,
            contactId: FEE_CONTACT_ID,
            date,
            cents: found.feeCents,
            account: FEE_ACCOUNT,
            taxType: "OPINPUT",
            description: "PartnerStack withdrawal fee",
          }),
        });
        return transactionId(res);
      });
    }
  }

  // 4. Remember it (free). After the Xero write, so a failed run can be re-run.
  //    A Table error is logged, not thrown: the entry is already in Xero.
  await ctx.step("record-ledger-row", async () => {
    try {
      await sdk.createTableRecords({
        table: LEDGER_TABLE,
        keyMode: "names",
        records: [
          {
            data: {
              "PartnerStack Key": entry.key,
              Kind: entry.kind,
              Program: entry.programName,
              "Amount USD": recordedCents / 100,
              "Entry Date": date,
              "Payout Batch": batch,
              "Xero Record": xeroRecord,
            },
          },
        ],
      });
      return { recorded: true };
    } catch (e) {
      console.log(`WARNING: Table write failed (${(e as Error).message}); Xero record ${xeroRecord} stands`);
      return { recorded: false };
    }
  });

  return { outcome: entry.kind === "reward" ? "income-recorded" : "fee-recorded", key: entry.key, date, batch, xeroRecord };
});

export default workflow;
