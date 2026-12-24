// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/whatsapp-slack-bridge
// Deployed as `whatsapp-message-status`. Published as `workflow.ts` alongside `shared.ts`.
//
// WhatsApp "Message Status Updated" -> the message log, plus a failure notice
// where the sender will actually see it. Migration of the classic "Message
// Delivery" Zap. Also posts a note in the contact's Slack channel when a message
// was sent from the WhatsApp Business app, which the bridge can't otherwise see.
import { defineDurable } from "@zapier/zapier-durable";
import {
  ALERT_CHANNEL,
  BUSINESS_PHONE,
  C_CHANNEL,
  MESSAGES_TABLE,
  M_BODY,
  M_CREATED,
  M_DIRECTION,
  M_FROM,
  M_MESSAGE_ID,
  M_MESSAGE_TS,
  M_STATUS,
  M_TO,
  dropHeldReplies,
  findContactRows,
  findMessageRowsById,
  firstString,
  heldRepliesFor,
  isPromptLogRow,
  isoFromEpochMs,
  normalizeInput,
  normalizePhone,
  postToSlack,
  sdk,
  upsertMessageLog,
} from "./shared.ts";

/**
 * Who sent the message this update is about? WhatsApp never says outright, but
 * two things differ, and they have agreed on every message seen so far:
 *
 * - `pricing`: on delivered/read updates for API sends, absent for app sends.
 * - the message id: its encoded recipient is a phone number for API sends and a
 *   WhatsApp user id (`SG.1234…`) for app sends.
 *
 * Neither is documented by Meta, so one signal without the other is "unclear"
 * rather than a guess. "api" covers the bridge, the template Zap and any other
 * send through the API.
 */
export function messageOrigin(p: Record<string, any>): "app" | "api" | "unclear" {
  const userIdForm = /^[A-Z]{2}\./.test(recipientInMessageId(firstString(p.id) ?? ""));
  if (userIdForm && p.pricing == null) return "app";
  if (!userIdForm && p.pricing != null) return "api";
  return "unclear";
}

/** The recipient encoded in a `wamid.` id: two header bytes, a length, then the text. */
function recipientInMessageId(messageId: string): string {
  try {
    const bytes = atob(messageId.replace(/^wamid\./, ""));
    return bytes.slice(3, 3 + (bytes.charCodeAt(2) || 0));
  } catch {
    return ""; // not base64, so not a form we know
  }
}

/**
 * The Slack note. It never names a sender, because the app is on more than one
 * phone and the payload doesn't say which one was used, and it gives the time of
 * the event WhatsApp reported, not a send time we don't have.
 */
export function appMessageNote(status: string, stampSec: number | null): string {
  const when =
    stampSec == null
      ? ""
      : ` <!date^${stampSec}^{date_short_pretty} at {time}|${isoFromEpochMs(stampSec * 1000)}>`;
  const event =
    status === "read"
      ? `Read${when}. WhatsApp didn't say when it was sent, which may have been much earlier.`
      : `Delivered${when}.`;
  return (
    `:iphone: *A message was sent to this contact from the WhatsApp Business app.*\n` +
    `${event} WhatsApp doesn't share the text, so open the app to read it.`
  );
}

const workflow = defineDurable<Record<string, unknown>, unknown>(
  "whatsapp-message-status",
  async (ctx, rawInput) => {
    const p = (normalizeInput(rawInput) ?? {}) as Record<string, any>;

    const messageId = firstString(p.id);
    const status = (firstString(p.status) ?? "").toLowerCase();
    if (!messageId || !status) {
      console.log("skipping: payload carries no message id / status");
      return { skipped: true, reason: "no message id or status in payload" };
    }

    const recipient = normalizePhone(p.recipient_id);
    const businessPhone = normalizePhone(p.display_phone_number) ?? BUSINESS_PHONE;

    const stampMs = Number(firstString(p.timestamp) ?? "");
    const createdIso =
      Number.isFinite(stampMs) && stampMs > 0 ? isoFromEpochMs(stampMs * 1000) : null;

    // --- Sent from the WhatsApp Business app --------------------------------
    // One note per message, on whichever of `delivered` and `read` comes first.
    // Both can arrive within a second, and either can be repeated, so the note
    // belongs to the run whose log row is the oldest for this message id. A row
    // that already exists means an earlier update, or the bridge itself, got
    // here first: that falls through to the ordinary log update below.
    const origin = status === "failed" ? "api" : messageOrigin(p);
    if (origin !== "api") {
      const prior = await ctx.step("app-find-log", async () => findMessageRowsById(messageId));
      if (prior.length === 0) {
        const fresh: Record<string, unknown> = {
          [M_MESSAGE_ID]: messageId,
          [M_FROM]: businessPhone,
          [M_STATUS]: status,
          [M_DIRECTION]: "outbound",
        };
        if (recipient) fresh[M_TO] = recipient;
        if (createdIso) fresh[M_CREATED] = createdIso;
        const created = await ctx.step("app-claim-log", async () =>
          sdk.createTableRecords({
            table: MESSAGES_TABLE,
            keyMode: "names",
            records: [{ data: fresh }],
          }),
        );
        const mine = firstString((created as any)?.data?.[0]?.id);
        if (!mine) throw new Error(`message log row for ${messageId} was created without an id`);

        // Long enough for a competing run's row to be readable, and for the
        // bridge to log a send of its own that this update overtook.
        await ctx.wait("app-settle", 30);

        const rows = await ctx.step("app-recheck-log", async () => findMessageRowsById(messageId));
        const winner = rows[0];
        if (winner && String(winner.id) !== mine) {
          await ctx.step("app-release-claim", async () =>
            sdk.deleteTableRecords({ table: MESSAGES_TABLE, records: [mine] }),
          );
          // Falls through: this run's status still has to reach the winning row.
        } else {
          const logged = (winner?.data ?? {}) as Record<string, any>;
          if (firstString(logged[M_BODY], logged[M_MESSAGE_TS])) {
            console.log(`${messageId} was logged by the bridge; no note`);
            return { messageId, status, recipient, note: "skipped: sent by the bridge" };
          }
          // An event we failed to understand raises rather than disappearing:
          // it is already in the log, and an error costs no task. If this
          // starts happening, Meta has changed what messageOrigin() reads.
          if (origin === "unclear") {
            throw new Error(`can't tell whether ${messageId} was sent from the app or the API`);
          }
          if (!recipient) throw new Error(`app-sent message ${messageId} has no recipient_id`);

          const contactRows = await ctx.step("app-find-contact", async () =>
            findContactRows(recipient),
          );
          const channelId = firstString((contactRows[0]?.data ?? {})[C_CHANNEL]);
          if (!channelId) {
            console.log(`${messageId} was sent from the app to a contact with no Slack channel`);
            return { messageId, status, recipient, note: "skipped: contact has no Slack channel" };
          }
          await postToSlack(ctx, "app-post-note", {
            channel: channelId,
            text: appMessageNote(status, createdIso ? stampMs : null),
          });
          console.log(`posted an app-sent note for ${messageId}`);
          return { messageId, status, recipient, note: "posted" };
        }
      }
    }

    // Status updates only ever concern messages WE sent, so a row created here
    // is outbound by definition. This is the path that produced the 27 body-less
    // rows in the Table: it can beat the sending workflow's own log write, and
    // it is the only writer for the template-message Zap, which logs nothing.
    //
    // The status itself is applied monotonically inside upsertMessageLog —
    // WhatsApp does not guarantee webhook ordering, and the classic Zap
    // overwrote unconditionally, so a late `delivered` clobbered `read`.
    const row = await upsertMessageLog(ctx, "log", {
      messageId,
      from: businessPhone,
      to: recipient,
      // Seeds Created only when the row is new — upsertMessageLog treats it as
      // fill-only, so a `read` receipt hours later cannot restate the message's
      // own timestamp.
      createdIso,
      status,
      direction: "outbound",
    });

    if (status !== "failed") {
      console.log(`status ${status} for ${messageId}`);
      return { messageId, status, recipient };
    }

    // --- Failure ------------------------------------------------------------
    const errTitle = firstString(p.errors?.[0]?.title, p.errors?.title);
    const errDetail = firstString(
      p.errors?.[0]?.error_data?.details,
      p.errors?.[0]?.details,
      p.errors?.error_data?.details,
    );
    const detail = [errTitle, errDetail].filter(Boolean).join(" — ") || "no error detail supplied";

    // The template asking to continue didn't arrive, so nothing held behind it
    // ever will. Its failure can beat the outbound Zap's own note of having
    // sent it, so look twice while something is held and unexplained.
    let prompt = isPromptLogRow(row);
    if (recipient && !prompt) {
      let holds = await ctx.step("find-held-replies", async () => heldRepliesFor(recipient));
      if (holds.some((h) => h.status === "held") && !holds.some((h) => h.promptId === messageId)) {
        await ctx.wait("held-settle", 30);
        holds = await ctx.step("recheck-held-replies", async () => heldRepliesFor(recipient));
      }
      prompt = holds.some((h) => h.promptId === messageId);
    }
    let heldFailed = 0;
    if (recipient && prompt) {
      heldFailed = await dropHeldReplies(
        ctx,
        "prompt-failed",
        recipient,
        "failed",
        `:x: *Not sent.* WhatsApp didn't deliver the message asking if it's OK to continue, ` +
          `so what was on hold here has been dropped.\n${detail}\n` +
          `You can reply once they write to us, or reach them another way.`,
      );
    }

    // Thread the failure onto the Slack message that caused it, so the person
    // who typed it finds out. The classic Zap only posted a message id into
    // #zap-alerts, which nobody could trace back to a conversation.
    const slackTs = firstString((row?.data ?? {})[M_MESSAGE_TS]);
    let notifiedInChannel = heldFailed > 0;

    if (recipient && slackTs && !prompt) {
      const contactRows = await ctx.step("find-contact", async () => findContactRows(recipient));
      const channelId = firstString((contactRows[0]?.data ?? {})[C_CHANNEL]);
      if (channelId) {
        await postToSlack(ctx, "post-failure-in-thread", {
          channel: channelId,
          text:
            `:x: *This message was not delivered.*\n${detail}\n\n` +
            `If that's because WhatsApp's 24-hour reply window has closed, send it again: ` +
            `it will be put on hold while the customer is asked if it's OK to continue.`,
          threadTs: slackTs,
        });
        notifiedInChannel = true;
      }
    }

    // Keep the #zap-alerts notice as the backstop, and say plainly when the
    // sender could not be told in-channel.
    await postToSlack(ctx, "post-failure-alert", {
      channel: ALERT_CHANNEL,
      text:
        `WhatsApp message \`${messageId}\` failed to send` +
        (recipient ? ` to ${recipient}` : "") +
        `.\n${detail}` +
        (notifiedInChannel
          ? ""
          : `\n_Could not notify the sender in their channel — no Slack message ts or channel ` +
            `on record for this message, or it was a template with nothing left on hold._`),
    });

    console.log(`failed ${messageId}: ${detail} (in-channel notice: ${notifiedInChannel})`);
    return { messageId, status, recipient, detail, notifiedInChannel };
  },
);

export default workflow;
