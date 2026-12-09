// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/internal-user-ids-to-table-and-notion
// Deployed as `internal-user-ids-linear`. Published as `workflow.ts` alongside `sync.ts`.
import { defineDurable } from "@zapier/zapier-durable";
import { runUserIdSync } from "./sync.ts";

// The name must be a string literal here, not built in sync.ts (see there).
export default defineDurable("internal-user-ids-linear", async (ctx, rawInput) =>
  runUserIdSync(ctx, "linear", rawInput),
);
