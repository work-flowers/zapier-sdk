import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/nasri-setup-sessions-call-logs

const sdk = createZapierSdk();

const NOTION_APP = "NotionCLIAPI";
const NOTION_CONNECTION = "notion_wf";
const TABLE_APP = "TableCLIAPI@1.27.1";

// Notion data sources.
const SETUP_CALLS_DS = "2e291b07-11ac-8174-bbba-000b8f484c55";
const DISCOVERY_CALLS_DS = "0106ac84-661a-4d9e-b002-8a725d39409d";

// Zapier Table for event-id → Notion-page-id dedup.
const EVENT_MAP_TABLE = "01KEH005N86DYJF1J9A0C8WY9Y";

const NASRI_NOTION_USER = "2a1d872b-594c-81b3-8b20-0002c9c6f363";

// Every Cal.com booking links back here from its description.
const CAL_COM_MARKER = "notionpartners.cal.com";

// Discovery calls are recognised by event title. The description only carries a
// generic /booking/<uid> link, never the address of the page that was booked.
const DISCOVERY_CALL_TITLE = "discovery call with nasri";

const NO_DEFAULT_TEMPLATE_MESSAGE = "No default template is configured";

const InputSchema = z
  .object({
    id: z.string().nullable().optional(),
    summary: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    "attendees[]email": z.string().nullable().optional(),
    attendees: z
      .array(
        z
          .object({
            email: z.string().nullish(),
            self: z.boolean().nullish(),
          })
          .loose(),
      )
      .nullish(),
    start: z
      .object({ dateTime: z.string().nullable().optional() })
      .loose()
      .nullable()
      .optional(),
    end: z
      .object({ dateTime: z.string().nullable().optional() })
      .loose()
      .nullable()
      .optional(),
  })
  .loose();

// What a Zapier Tables find_record hit looks like: the row sits under `old`.
// A miss is an empty `data` array.
type TableHit = {
  old?: { data?: { f1?: string | null; f2?: string | null } | null } | null;
};

function normalizeInput(raw: unknown): unknown {
  if (typeof raw === "string") return JSON.parse(raw);
  return raw;
}

export default defineDurable(
  "nasri-setup-sessions-call-logs",
  async (ctx, rawInput) => {
    const input = InputSchema.parse(normalizeInput(rawInput));

    const desc = (input.description ?? "").toLowerCase();
    if (!desc.includes(CAL_COM_MARKER)) {
      return { skipped: true, reason: "not-calcom-booking" };
    }

    const eventId = input.id;
    if (!eventId) {
      return { skipped: true, reason: "missing-event-id" };
    }

    const isDiscoveryCall = (input.summary ?? "")
      .toLowerCase()
      .includes(DISCOVERY_CALL_TITLE);

    // The invitee is the first attendee who is not the calendar owner.
    const inviteeEmail =
      input["attendees[]email"] ??
      input.attendees?.find((a) => !a.self && a.email)?.email ??
      "";

    // Dedup: check if this event was already logged.
    const lookup = await ctx.step("find-event-in-table", async () =>
      sdk.runAction({
        appKey: TABLE_APP,
        actionType: "search",
        actionKey: "find_record",
        inputs: {
          table_id: EVENT_MAP_TABLE,
          filter_count: "1",
          field_data_key: "data__f1",
          operator: "exact",
          lookup_value: eventId,
        },
      }),
    );

    const hit = lookup.data[0] as TableHit | undefined;

    if (hit) {
      const notionPageId = hit.old?.data?.f2;
      if (!notionPageId) {
        throw new Error(
          `Table record for event ${eventId} has no Notion page ID in f2`,
        );
      }

      // Call Status is left alone on purpose: by the time a booking is edited it
      // may already say Completed or No-show, and that must not be reset.
      await ctx.step("update-logged-call", async () =>
        sdk.runAction({
          appKey: NOTION_APP,
          actionType: "write",
          actionKey: "update_database_item",
          connection: NOTION_CONNECTION,
          inputs: {
            datasource: isDiscoveryCall ? DISCOVERY_CALLS_DS : SETUP_CALLS_DS,
            page: notionPageId,
            "properties|||Name|||title": input.summary ?? "",
            use_zapier_datetime_fields: true,
            "Call Date": [
              {
                "properties|||Call Date|||date__start":
                  input.start?.dateTime ?? "",
                "properties|||Call Date|||date__end":
                  input.end?.dateTime ?? "",
              },
            ],
          },
        }),
      );

      return {
        updated: true,
        type: isDiscoveryCall ? "discovery-call" : "setup-session",
        eventId,
        notionPageId,
      };
    }

    // --- New event ---

    if (isDiscoveryCall) {
      // Route to Discovery Calls database.
      const fields: Record<string, unknown> = {
        datasource: DISCOVERY_CALLS_DS,
        "properties|||Name|||title": input.summary ?? "",
        "properties|||Email|||email": inviteeEmail,
        "properties|||Call Status|||select": "Upcoming",
        "properties|||Consultant|||people": [NASRI_NOTION_USER],
        "properties|||Meeting Description|||rich_text":
          input.description ?? "",
        use_zapier_datetime_fields: true,
        "Call Date": [
          {
            "properties|||Call Date|||date__start":
              input.start?.dateTime ?? "",
            "properties|||Call Date|||date__end": input.end?.dateTime ?? "",
          },
        ],
      };

      // First attempt uses the database's default template. If none is
      // configured, the step reports that so the fallback can run in its own step.
      const templated = await ctx.step("create-discovery-call", async () => {
        try {
          return {
            result: await sdk.runAction({
              appKey: NOTION_APP,
              actionType: "write",
              actionKey: "create_database_item",
              connection: NOTION_CONNECTION,
              inputs: { ...fields, template_mode: "default" },
            }),
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes(NO_DEFAULT_TEMPLATE_MESSAGE)) {
            return { result: null };
          }
          throw err;
        }
      });

      const createResult =
        templated.result ??
        (await ctx.step("create-discovery-call-without-template", async () =>
          sdk.runAction({
            appKey: NOTION_APP,
            actionType: "write",
            actionKey: "create_database_item",
            connection: NOTION_CONNECTION,
            inputs: fields,
          }),
        ));

      const notionPageId = String(
        (createResult.data[0] as Record<string, unknown>)?.id ?? "",
      );

      await ctx.step("store-discovery-event-mapping", async () =>
        sdk.runAction({
          appKey: TABLE_APP,
          actionType: "write",
          actionKey: "create_record",
          inputs: {
            table_id: EVENT_MAP_TABLE,
            new__data__f1: eventId,
            new__data__f2: notionPageId || eventId,
          },
        }),
      );

      return { created: true, type: "discovery-call", eventId, notionPageId };
    }

    // Route to Setup Calls database (default path).
    const setupFields: Record<string, unknown> = {
      datasource: SETUP_CALLS_DS,
      "properties|||Name|||title": input.summary ?? "",
      "properties|||Remarks|||rich_text": "",
      "properties|||Call Status|||select": "Upcoming",
      "properties|||Consultant|||people": [NASRI_NOTION_USER],
      "properties|||Email|||email": inviteeEmail,
      "properties|||Meeting Description|||rich_text": input.description ?? "",
      use_zapier_datetime_fields: true,
      "Call Date": [
        {
          "properties|||Call Date|||date__start": input.start?.dateTime ?? "",
          "properties|||Call Date|||date__end": input.end?.dateTime ?? "",
        },
      ],
    };

    const templatedSetup = await ctx.step("create-setup-call", async () => {
      try {
        return {
          result: await sdk.runAction({
            appKey: NOTION_APP,
            actionType: "write",
            actionKey: "create_database_item",
            connection: NOTION_CONNECTION,
            inputs: { ...setupFields, template_mode: "default" },
          }),
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes(NO_DEFAULT_TEMPLATE_MESSAGE)) {
          return { result: null };
        }
        throw err;
      }
    });

    const createResult =
      templatedSetup.result ??
      (await ctx.step("create-setup-call-without-template", async () =>
        sdk.runAction({
          appKey: NOTION_APP,
          actionType: "write",
          actionKey: "create_database_item",
          connection: NOTION_CONNECTION,
          inputs: setupFields,
        }),
      ));

    const notionPageId = String(
      (createResult.data[0] as Record<string, unknown>)?.id ?? "",
    );

    await ctx.step("store-setup-event-mapping", async () =>
      sdk.runAction({
        appKey: TABLE_APP,
        actionType: "write",
        actionKey: "create_record",
        inputs: {
          table_id: EVENT_MAP_TABLE,
          new__data__f1: eventId,
          new__data__f2: notionPageId || eventId,
        },
      }),
    );

    return { created: true, type: "setup-session", eventId, notionPageId };
  },
);
