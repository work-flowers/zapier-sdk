// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/internal-user-ids-to-table-and-notion
// Deployed as `internal-user-ids-supercut`. Published as `workflow.ts` alongside `sync.ts`.
// Trigger: API by Zapier "New Item From API" poll (App235435CLIAPI@2.2.4; 2.2.2 is deprecated), see zap.json.
import { defineDurable } from "@zapier/zapier-durable";
import { runUserIdSync } from "./sync.ts";

// The name must be a string literal here, not built in sync.ts (see there).
export default defineDurable("internal-user-ids-supercut", async (ctx, rawInput) =>
  runUserIdSync(ctx, "supercut", rawInput),
);
