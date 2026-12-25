// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/whatsapp-slack-bridge
// Deployed as `slack-reply-to-whatsapp`. Published as `workflow.ts` alongside `shared.ts`.
//
// A human's reply in a `whatsapp-*` Slack channel -> a WhatsApp message back to
// the customer. Migration of the classic "Slack Replies -> WhatsApp" Zap.
// Typed after WhatsApp's 24-hour window has shut, the reply is held and the
// customer is asked, by template, whether we can continue (see holdReply).
import { defineDurable } from "@zapier/zapier-durable";
import {
  C_PHONE,
  M_MESSAGE_ID,
  SERVICE_WINDOW_MS,
  cannotReceivePrompt,
  deliverReply,
  dropHeldReplies,
  findContactByChannel,
  findMessageRowsByTs,
  firstString,
  hasOptedOut,
  heldRepliesFor,
  holdReply,
  isBridgeChannelName,
  isCancelCommand,
  isPromptLogRow,
  isoFromEpochMs,
  lastInboundAtMs,
  mentionsTeam,
  normalizeInput,
  normalizePhone,
  postToSlack,
} from "./shared.ts";

/**
 * Slack message subtypes this workflow treats as a real human reply.
 *
 * Everything else — joins, leaves, edits, deletions, topic changes — is
 * channel noise that must not be relayed to a customer.
 */
const RELAYABLE_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

const workflow = defineDurable<Record<string, unknown>, unknown>(
  "slack-reply-to-whatsapp",
  async (ctx, rawInput) => {
    const p = (normalizeInput(rawInput) ?? {}) as Record<string, any>;

    // --- Free early exits ---------------------------------------------------
    // This trigger fires for every public message in the workspace, so almost
    // every run ends here. The classic Zap had no cheap way to discard one: it
    // went straight into a Find Record with success-on-miss off, so every
    // Slack message posted anywhere outside a whatsapp-* channel produced a
    // hard Zap error. Returning early costs no task and raises nothing.

    const subtype = firstString(p.subtype);
    if (subtype && !RELAYABLE_SUBTYPES.has(subtype)) {
      return { skipped: true, reason: `slack subtype ${subtype}` };
    }

    // Our own inbound workflow posts into these channels as a bot. Relaying a
    // bot message would loop it straight back to WhatsApp. The trigger is also
    // published with listen_for_bots: false; this is the belt to that braces.
    if (firstString(p.bot_id) || p.user?.is_bot === true) {
      return { skipped: true, reason: "bot message" };
    }

    const channelId = firstString(p.channel, p.channel?.id);
    if (!channelId) return { skipped: true, reason: "no channel in payload" };

    // Cheapest possible check when the trigger gives us a name at all.
    const channelName = firstString(p.channel_name, p.channel?.name);
    if (channelName && !isBridgeChannelName(channelName)) {
      return { skipped: true, reason: `channel ${channelName} is not a WhatsApp channel` };
    }

    // Table reads are free, so this is still a no-task exit.
    const contact = await ctx.step("find-contact", async () => findContactByChannel(channelId));
    if (!contact) {
      return { skipped: true, reason: "no WhatsApp contact mapped to this Slack channel" };
    }

    const recipient = normalizePhone((contact.data ?? {})[C_PHONE]);
    if (!recipient) {
      return { skipped: true, reason: "contact row has no usable phone number" };
    }

    const text = firstString(p.text);
    const files: any[] = Array.isArray(p.files) ? p.files : [];
    if (!text && files.length === 0) {
      return { skipped: true, reason: "message has neither text nor files" };
    }

    const slackTs = firstString(p.ts);
    const threadTs = firstString(p.thread_ts);

    // --- "cancel" takes back a held reply ----------------------------------
    // Checked before anything can be sent, and only ever swallowed when there
    // is a held reply it could mean. Otherwise it is an ordinary message.
    if (isCancelCommand(text)) {
      const holds = await ctx.step("find-held-replies", async () => heldRepliesFor(recipient));
      const inThread = holds.filter((h) => threadTs != null && h.threadTs === threadTs);
      const anyHeld = holds.some((h) => h.status === "held");
      if (inThread.length > 0 || anyHeld) {
        const cancelled = await dropHeldReplies(
          ctx,
          "cancel",
          recipient,
          "cancelled",
          `:no_entry_sign: *Cancelled.* What was on hold here won't be sent.`,
          (h) => h.threadTs === threadTs,
        );
        if (cancelled === 0) {
          await postToSlack(ctx, "cancel-nothing-note", {
            channel: channelId,
            text:
              inThread.length > 0
                ? `:information_source: Nothing is on hold in this thread any more, so there was nothing to cancel.`
                : `:information_source: Nothing was cancelled, and "cancel" wasn't sent to them. ` +
                  `Reply \`cancel\` in the thread of the message that's on hold.`,
            threadTs: threadTs ?? slackTs,
          });
        }
        return { skipped: true, reason: "cancel command", recipient, cancelled };
      }
    }

    // --- Quote the WhatsApp message this Slack thread belongs to ----------
    // The permission template is logged against the thread it is about, so step
    // over it: the customer should see their conversation quoted, not that.
    let contextMessageId: string | null = null;
    if (threadTs) {
      const parent = await ctx.step("find-quoted-message", async () =>
        findMessageRowsByTs(threadTs),
      );
      const quoted = parent.find((row) => !isPromptLogRow(row));
      contextMessageId = firstString((quoted?.data ?? {})[M_MESSAGE_ID]);
    }

    // --- The 24-hour service window ---------------------------------------
    // WhatsApp only allows a freeform message within 24h of the customer's last
    // message. The classic Zap sent regardless: the send "succeeded" at Zapier
    // and then failed at Meta, surfacing only as a message id in #zap-alerts.
    const nowMs = await ctx.step("read-clock", async () => Date.now());
    const lastInbound = await ctx.step("find-last-inbound", async () =>
      lastInboundAtMs(recipient),
    );

    if (lastInbound == null || nowMs - lastInbound > SERVICE_WINDOW_MS) {
      const ago =
        lastInbound == null
          ? "we have no message from them on record"
          : `their last message was ${Math.floor((nowMs - lastInbound) / 3600000)}h ago`;

      const optedOut = await ctx.step("check-opt-out", async () => hasOptedOut(recipient));

      // Cases where asking the customer is wrong or can't work: say so and
      // leave it with the person who typed it.
      const blocked = !slackTs
        ? "Slack gave no timestamp for this message, so it can't be put on hold."
        : mentionsTeam(text)
          ? "It tags someone on the team, so I took it as an internal note and didn't put it on hold. " +
            "If it was meant for the customer, send it again without the tag."
          : optedOut
            ? "They asked to stop receiving messages, so I haven't asked them to continue. " +
              "You can reply once they write to us again."
            : cannotReceivePrompt(recipient)
              ? "WhatsApp doesn't deliver the message that asks to continue to +1 numbers, so I haven't " +
                "put this on hold. You can reply once they write to us, or reach them another way."
              : null;
      if (blocked || !slackTs) {
        await postToSlack(ctx, "warn-window-closed", {
          channel: channelId,
          text: `:warning: *Not sent.* WhatsApp's 24-hour reply window is closed (${ago}).\n${blocked}`,
          threadTs: threadTs ?? slackTs,
        });
        console.log(`window closed for ${recipient}; reply not sent or held`);
        return { skipped: true, reason: "service window closed", recipient, blocked };
      }

      const hold = await holdReply(ctx, {
        recipient, channelId, slackTs, threadTs, text, files, contextMessageId, nowMs, ago,
      });
      console.log(`window closed for ${recipient}: ${JSON.stringify(hold)}`);
      return { recipient, channelId, slackTs, ...hold };
    }

    const sent = await deliverReply(ctx, "", {
      recipient,
      channelId,
      slackTs,
      text,
      files,
      contextMessageId,
      createdIso: isoFromEpochMs(nowMs),
    });

    if (sent.length === 0) {
      return { skipped: true, reason: "nothing could be sent", recipient };
    }

    console.log(
      `sent ${sent.length} message(s) to ${recipient} ` +
        `(${sent.map((s) => s.kind).join(", ")})`,
    );
    return { recipient, channelId, slackTs, sent, quoted: contextMessageId };
  },
);

export default workflow;
