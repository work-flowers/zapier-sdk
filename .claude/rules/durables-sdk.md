<!-- shared-rules v3 · upstream: work-flowers/zapier-durables-template
     BYTE-IDENTICAL ACROSS ALL ZAP REPOS. Do not add repo-specific facts here —
     connection ids, data-source state, named Zaps, account ids and workspace
     details belong in that repo's CLAUDE.md. Anything written here propagates
     to every client repo on the next sync. -->

# Zapier Durables — writing the code

Companion to `durables.md`, which covers how a Zap repo ships. This file covers
writing durable code: the runtime's guards, the SDK's sharp edges, and the guard
and retry design lessons that were learned by shipping the wrong thing.

## The determinism guard

**Never write `new Date` (or `Date.now()`, `Math.random()`, `fetch`, `setTimeout`) in a durable's workflow body — only inside a `ctx.step`.** `@zapier/zapier-durable` monkey-patches those globals at startup and runs the workflow function in GUARDED mode, so a call outside a step throws `DeterminismViolation: Non-deterministic API "…" called in GUARDED mode`. **The `Date` guard is argument-blind:** its Proxy's `construct` trap asserts *before* looking at the arguments, so `new Date(ms)` and `new Date(Date.UTC(y, m, d))` — both perfectly deterministic — fail exactly as hard as a bare `new Date()`. (`Date.UTC` and `Date.parse` are unguarded, since the `get` trap only special-cases `now`, but don't build on that.)

- **Calendar arithmetic:** integer maths, no `Date` at all. Use the `daysFromCivil` / `isoDateFromEpochMs` / `daysInMonth` helpers — `CLAUDE.md` names where this repo's copy lives. Wrapping pure date formatting in a `ctx.step` is pointless. A step costs no tasks, but it is journaled and retried, and a format call needs neither.
- **A genuine clock read:** wrap it, e.g. `await ctx.step("today", async () => isoDateFromEpochMs(Date.now()))`. The value is then fixed for every retry of that run, which is the whole point of the rule.
- **Nothing catches this before production.** The guard is a runtime component of the durable package — not a lint, not a publish-time check — so `tsc` passes and `publish-workflow-version` succeeds, and the failure only appears when a real payload reaches that line. It has cost a Zap 100% of its runs, and the same latent bug has shipped twice. **When testing a new durable with `run-durable`, use a payload that reaches the main path**, not one that returns at an early guard clause — a skip-path test proves nothing about the code after it.

## Type-check before publishing

**Nothing on the publish path runs `tsc` for you.** `npm install --no-save` the pinned deps into a scratch directory, then:

```
npx tsc --target es2022 --module nodenext --moduleResolution nodenext --strict --skipLibCheck --noEmit workflow.ts
```

Adding `--noUnusedLocals` catches constants left behind by a port. Where a Zap publishes extra `source_files` with `.ts` import specifiers, add `--allowImportingTsExtensions`.

**`defineDurable`'s input generic is constrained from 0.10.1 onward.** The signature is `defineDurable<TInput extends Record<string, unknown>, TOutput>`, so the plausible `defineDurable<unknown, unknown>(name, run)` form fails with `TS2344: Type 'unknown' does not satisfy the constraint 'Record<string, unknown>'`. Omit the type parameters — the declared input type is a half-truth anyway, since a webhook payload may arrive as a (sometimes double-encoded) JSON string. Nobody noticed this for weeks because nothing on the publish path runs `tsc`, so the broken form published and ran fine.

**Corollary: a Zap compiling is not evidence anyone ever compiled it.** Type-check before assuming an untouched file is clean.

Also watch the call shape: `defineDurable` takes `(name, async (ctx, rawInput) => …)`. The plausible-looking `(name, options, async (input, ctx) => …)` publishes fine and then fails at run time with `durable.run is not a function`.

## The publish-time analyzer

**`publish-workflow-version` runs a static analyzer over the source and refuses on what it finds** — `ZAPIER_VALIDATION_ERROR: Analyzer found N error(s)`. First seen 2026-09-03, on code that had published cleanly three weeks earlier, so any Zap's *next* republish can fail on patterns that were fine at its last one. The publisher aborts at the first failing directory, so nothing is half-published, but the repo sits ahead of Zapier until a fix PR touching every affected `workflow.ts` merges. Rules confirmed by probing (the kinds are "extensible", so expect more):

- **`invalid-step-call` — in the workflow body, `ctx.step` needs a string-literal id and an inline async callback.** A template literal, the `{ name, run }` options form with a template, and a call expression as the id are all rejected. **The analyzer does not follow `ctx` into a helper**, so a step whose id must carry a loop index belongs in a function that takes `ctx` as a parameter — `helper(ctx, stepPrefix, …)` with ``ctx.step(`${stepPrefix}-${i}`, …)`` inside. The runtime still needs the index: two steps with one id in the same run collide.
- **`out-of-range-durable-option` — `ctx.wait` seconds must be a safe integer 1..31536000.** The analyzer resolves constants and flags the literal at the *declaration*; a `> 0` guard around the call does not help. A retired `const X_SECONDS = 0` feeding a dead `ctx.wait` fails the publish — delete the dead call and leave a comment saying what to put back.
- **`missing-run-function` — `defineDurable`'s NAME argument must be a string literal.** Pass it as a constant (`const WORKFLOW_NAME = "x"; defineDurable(WORKFLOW_NAME, async (ctx, input) => …)`) and the analyzer loses track of the handler and refuses with `defineDurable must pass an async (ctx, input) => { ... } handler`, pointing at the `defineDurable(` line. Same call with `"x"` inline passes; the generics (`defineDurable<Input, unknown>`) are not the problem. First seen 2026-09-25, on a Zap whose sibling with an inline literal had published minutes earlier in the same run. If the name is also used elsewhere (a mirror description, a marker), keep the constant for those uses and repeat the literal at the call.
- **`no-steps` — a durable must contain at least one `ctx.step`.** One with none is refused with `Analyzer found 1 error(s): no-steps … Add a step with ctx.step(...)`. First seen 2026-10-15, on a log-only probe; even a throwaway durable that only logs its input needs one trivial step.
- **`malformed-run-action` — the analyzer reads every `sdk.runAction` a `ctx.step` reaches, and inside a helper it accepts only string literals or the helper's own parameters for the app, action type and action key.** The refusal is `` `ctx.step` calls the SDK action without all of its app, action type, and action key ``, pointing at the `ctx.step` line, not at the `runAction`. First seen 2026-10-07 (worked around then by moving the step into a helper that takes `ctx`), and again on 2026-12-11, on a step that called a `rawRequest(method, path)` helper whose `runAction` took `appKey: XERO_APP_KEY`, a module-level constant. The analyzer *does* follow plain helpers called from a step (unlike `ctx` passed into a helper, above). Pinned down by probe publishes on 2026-12-11:
  - **Passes:** in the step body, literals or constants (`appKey: APP_KEY` resolves there); in a helper, literals, or parameters fed anything at the call site, even a constant or a runtime value (`helper(APP_KEY, "write", KEY)`); helpers nested two deep; arrow-function helpers; `app`/`action` in place of `appKey`/`actionKey`.
  - **Refused:** in a helper, any of the three taken from a module constant *or* a local `const` (`const app = "…"` inside the helper fails too); and, even inline in the step, `sdk.runAction(buildArgs())` or `{ ...buildArgs(), inputs }`, where the three keys are not written on the call.
  - **Fix:** write the `sdk.runAction({ appKey: "…", actionType: "…", actionKey: "…", … })` call inside each step and move only the input-building into a helper (`inputs: buildInputs(method, path, …)`), or keep the helper and pass the three as parameters. A helper that takes `ctx` and runs its own `ctx.step` is outside this check, since the analyzer does not follow `ctx`.
  - **Expect it on a republish of untouched code.** The 2026-10-07 case was refused on code unchanged for two months, so a constant-keyed helper reached from a step can fail the next time its file is published for any reason, including a dependency bump.
- **`missing-action-inputs` — a `runAction` whose `inputs` is an object literal is checked against the action's required fields.** One missing a required input is refused with `` The `<App>` `<action>` call leaves required input '<Label>' (`<key>`) unset or empty ``, pointing at the `inputs` literal. Seen on the same 2026-12-11 probe (a `_zap_raw_request` with no `url`). It does not reach into helpers: the same empty `inputs` inside a helper's `runAction` was not flagged, so passing this check is no proof the inputs are complete.

Check locally with `npx zapier-sdk-experimental validate-workflow "$(jq -n --rawfile w workflow.ts '{"/workflow.ts": $w}')" --json` — the key must be the absolute logical path `/workflow.ts` (a bare `workflow.ts` is `Invalid key in record`). **The endpoint sits behind a CDN/WAF rule that sometimes returns `403 Request blocked` — and it is a content heuristic, not a size limit.** On 2026-10-15 a 26 KB and a 13 KB workflow validated fine, while a 12 KB one was blocked once its body grew past ~2.4 KB, so a 403 says nothing about the code and shrinking the file is not the fix. **The reliable fallback is a real publish into a throwaway container:** `create-workflow --private`, `publish-workflow-version --manual --disabled`, read the analyzer result, then `delete-workflow`. The publish endpoint is not behind the same rule, and a private, disabled, manual-trigger container can neither fire nor be seen by anyone else (it is the one place repo rule 7's ban on private containers does not apply, because it never outlives the check). Either way, grep the body (from the `defineDurable(` line down) for ``ctx.step(` ``, for `ctx.wait(` with a non-literal duration, and for any `sdk.runAction` in a helper whose app, action type or action key is a constant rather than a literal or parameter, before publishing.

## Multi-file workflows

**Multi-file `source_files` works** — verified 2026-08-05 on `@zapier/zapier-durable` **0.11.1 and 0.12.3**. Pass extra keys alongside `workflow.ts`: `{"workflow.ts": …, "helper.ts": …}`.

**The import specifier MUST carry an explicit `.ts` extension.** `import … from "./helper.ts"` resolves; `"./helper.js"` — the specifier `--module nodenext` would normally want — fails at run time with `ERR_MODULE_NOT_FOUND: Cannot find module '/vercel/sandbox/helper.js'`. The file IS uploaded; only the specifier is wrong, so the error reads like a missing file.

## Triggering another Zap

**Any Zap can trigger any other Zap — there is no such thing as a sub-Zap.** A durable can fire any other workflow whose required input fields its payload satisfies; a `[Sub-Zap]` prefix in a legacy classic Zap is naming, not a platform concept, and nothing needs to be structured as a "child".

Fan out with `sdk.triggerWorkflow({ workflow: <workflow_id>, input })` rather than a plain `fetch` to the public catch URL — the durable sandbox's network allowlist blocks `hooks.zapier.com`, and the internal `trigger_url` needs a JWT the durable cannot mint.

Any fan-out creates a cycle risk. Bound it explicitly: a hop counter refused past a fixed depth, a flag the callee sets that forbids fanning back out, and a guard on the *specific* state that should fan out rather than merely "the earlier guard passed".

**Fan-out multiplies the app actions.** Each workflow started by `sdk.triggerWorkflow` is a run of its own, billed for the app actions it runs. Zapier's billing article doesn't say whether the `triggerWorkflow` call itself is billed, so count it as 1 task until that is verified.

## Connections

**Connection listings hide shared connections by default, and that looks exactly like "the connection doesn't exist".** The default filter is the caller's own connections, so one another user owns and shared with the account simply does not appear. **Ask for shared explicitly on either path:** over MCP, `list_zapier_connections` with `include_shared: true` (it also reports `is_shared` per row); on the CLI, `--include-shared`, itself gated behind the top-level `--can-include-shared-connections` flag (or `ZAPIER_CAN_INCLUDE_SHARED_CONNECTIONS=true` / `canIncludeSharedConnections` in `.zapierrc`).

**A connection owned by another user and shared with the account CAN be bound and used by a durable** — verified on a QuickBooks connection with `use` + `test` permission only: dynamic field discovery resolved that org's own custom fields and a read-only `run-action` returned live records. So shared connections are not blocked in general — **but verify each one before building on it**, because per-user entitlement walls do exist. Cheapest check: read the action's input fields bound to that connection (dynamic fields only resolve on a working auth) — `inspect_zapier_actions` over MCP, `list-action-input-fields <app> <type> <action> --connection <id>` on the CLI — then one read-only probe.

## Action input fields

**An invalid dynamic-enum value returns an empty result, not an error.** A search with `search_field: "Id"` instead of the valid lowercase `"id"` returned zero rows and no error. When a search action mysteriously finds nothing, check the field's real choices before assuming the data is missing — `inspect_zapier_actions` with `enum_property` over MCP, `list-action-input-field-choices` on the CLI.

**`sdk.runAction` accepts an array ONLY where the field declares `value_type: ARRAY` with an `items` type.** Otherwise the field is scalar-only, and a classic Zap's line-item arrays cannot be ported. This is the single biggest porting trap found so far, and it kills a whole class of migration outright.

**A `fieldset` in `list-action-input-fields` output is only a display grouping, not a real input.** The SDK synthesises it in `transformNeedsToFields` from each field's `parent_key`, so a `line_items` fieldset key does **not** exist as an input — nesting an array of per-line objects under it is silently ignored, and you get a misleading "you must provide Line Items - Amount" from the top-level validator instead. Submit the flat child keys.

## Retry design

**"Retryable" is a claim about WHY something failed, and if the why is wrong the retry converts a readable error into an unreadable one.** A real case: a duplicate-document-number fault was classified retryable, reasoning that a collision means another run took the number between our read and our write — recompute and it clears. True for a race. False when the number is held by a record the query cannot see, so all three attempts recomputed the same doomed number and the record could never be written.

- **Exhausting a `ctx.step`'s attempts DESTROYS the vendor's message.** The step reports only `"Step … exhausted all retry attempts"`, so the run falls through to whatever branch handles transient failure and reports something like "could not reach the vendor, please try again in a minute" — while the vendor was answering normally and the retry could never succeed. A wrong retry flag does not just waste attempts; it actively misinforms whoever reads the record, and tells them to do the one thing that cannot work.
- **Absorb the race where it happens, and let genuine rejections fail fast.**
- **Make the retry provably terminate.** Recomputing "the next free value" can return the same value forever when the blocker is invisible to the computation. Step explicitly past the value just tried when the recomputed one has not moved, rather than trusting the recomputation to advance.
- **Only retry an error that guarantees no write happened.** A retry on an ambiguous failure risks double-writing — a duplicate invoice, a duplicate order.
- **Ask of every write whether REPLAYING it lands in the same state or errors. "Idempotent" is a property of the specific call, not of the HTTP verb.** A repeated `PATCH` of *properties* is harmless; a repeated `PATCH` that performs a *state transition* is not. Notion's `PATCH { in_trash: true }` on an already-trashed page answers `400 Can't edit block that is archived` — and because a 400 is (correctly) not retryable, the step throws on every attempt and kills the whole run **after the delete has already landed**. A real case: a sync applied 15/15 inserts and 492/492 updates, got 9 of 12 deletes done, then died on the tenth and left stale rows behind.
  - **The trap is that this looks like the safe half of a fix.** The same codebase had just hardened its *creates* against exactly this ambiguity and stopped there, on the reasoning that "a repeated PATCH is harmless". Both non-idempotent operations needed covering, and enumerating them means asking the replay question of each call rather than sorting by verb.
  - **The fix is to read the vendor's "already in that state" error as success**, matching *that* error only — the desired end state is the state you are being told it is already in. Keep the match narrow (status code AND message), so a `5xx` mentioning the same word stays retryable and every other `4xx` still throws, and make the predicate a pure exported function so the one string comparison that decides whether a run lives or dies is unit-tested rather than eyeballed.

## Guard design

**A property helper that coerces absence to a value DISARMS every guard downstream of it, and the guard is where everyone looks.** A real case: an order was invoiced at 0.00 because the unit price was blank, and the numeric helper mapped a blank Notion number to `0`. By the time the missing-fields pre-flight ran, "no price" and "priced at zero" were the same value. The pre-flight was not missing a check so much as *unable to have one*. Reviewing the guard finds nothing wrong with the guard. **The fix is a second helper that preserves absence, not a rewritten guard.**

**A vendor's uniqueness constraint may span record types you are not querying — check the constraint's real scope before deriving a value from a `MAX()`.** QuickBooks enforces `DocNumber` uniqueness *across* transaction types, so `SELECT MAX(DocNumber) FROM Invoice` returned a number already held by a credit memo. The error names the culprit — read it rather than assuming the sequence is yours. Do not over-correct to "query every record type" either; find the constraint's actual scope.

**A hardcoded constant carried over from a classic Zap port is unreviewed by default — treat every literal in a ported payload as an unverified assumption.** A real case: a `delivery_method_type: "PICKUP"` literal carried over from a classic Sub-Zap survived three published versions, so every sales order was flagged as a warehouse collection and the vendor silently substituted the warehouse address for the customer's. The address fields were mapped correctly the whole time — which is exactly why nobody found it by reading the mapping code.
