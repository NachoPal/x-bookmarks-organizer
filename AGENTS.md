# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

## What this is

Personal tool: fetch the owner's X bookmarks, LLM-categorize them into a nested tree, store in local
SQLite, browse in a local web viewer. Acceptance spec: `docs/prds/0001-x-bookmarks-organizer.md`.
Setup steps: `docs/setup.md`.

**Web app first.** All user-facing functionality (sync, categorization, ranking, reset, settings, etc.)
must be triggerable from the app UI - never require the CLI. CLI commands may remain as an
implementation detail / power-user fallback, but every capability needs an in-app path.

## Stack & layout

- TypeScript on Node (CommonJS, compiled with `tsc` to `dist/`). Entry `src/index.ts` (commands:
  default `run`, `login`, `serve`).
- Ingestion+categorization CLI and the Fastify web viewer both live under `src/`; tests are
  colocated `*.test.ts` (Vitest). `npm test` runs offline with no credentials and no network.
- The viewer can run a sync itself (issue #71, below); CLI and viewer build categorization through
  ONE shared path, `src/categorize/build.ts`.
- Web viewer static assets live in `src/web/public/` and are copied to `dist/` by
  `scripts/copy-assets.js` during `npm run build` (tsc alone does not copy them).

## Hard constraints (do not regress)

- **Categorization DEFAULTS to the Claude subscription, never the paid Anthropic API.** It routes
  through the provider abstraction (`src/llm/`, see below); the default adapter, `claude-cli`,
  shells out to the `claude` CLI in print mode and strips `ANTHROPIC_API_KEY` from the child env as
  its subscription-only invariant. Never make anything but `claude-cli` a default, and never import
  a provider SDK directly - the only one in the tree arrives through `pi-ai` (below). Two approved
  paid paths exist, each opt-in + key + billing line: the TypeSafe assignment categorizer (issue
  #61) and the `pi-ai` provider (issue #70), which reads an upstream's key (`ANTHROPIC_API_KEY`,
  `OPENCODE_API_KEY`, ... - `pi-upstreams.ts`) only for a pass the owner put on it. No code path may silently
  spend money, and any new paid path needs the same explicit opt-in + key + billing line.
- **A Claude SUBSCRIPTION is spent through `claude-cli` (Anthropic's own binary) by default.**
  Anthropic's terms reserve subscription OAuth for Claude Code and its own apps, and pi drives one
  only by impersonating Claude Code - so `pi-ai` refuses an `sk-ant-oat…` token and never reads
  `CLAUDE_CODE_OAUTH_TOKEN`. The owner has knowingly accepted that account risk for ONE opt-in
  route: the separate `pi-claude-subscription` provider (`src/llm/providers/pi-claude-subscription.ts`),
  which reads only `CLAUDE_CODE_OAUTH_TOKEN` via the credential chain, refuses a non-`sk-ant-oat`
  value (pi would bill an API key per token), is registered LAST, and carries
  `ProviderDefinition.warning` - shown under the selector and printed with the pass's billing line
  every run. Keep it a separate id (selecting it IS the opt-in), never a default, never a mode of
  `pi-ai`, and never drop the warning; do not "unify" `claude-cli` into it.
- **Categorization is two passes, and BOTH run on every sync that finds new bookmarks**
  (`src/ingest.ts`). Pass 1 (`src/categorize/taxonomy.ts`, Opus 5.5 at medium effort by default -
  `DEFAULT_TAXONOMY_EFFORT` in `config.ts`, the settings catalog's `defaultEffort` - configurable)
  owns EVERY category: on the first sync (no GENERATED category yet - `needsTaxonomyDesign`; the
  owner's own categories do not count, see "Owner categories" below) it `design`s a deep tree over
  all bookmarks at once; on every later sync it runs `incremental`ly
  (`buildIncrementalTaxonomyPrompt`) over only the NEW bookmarks against the WHOLE current tree
  (descriptions + `[owner]` markers) and answers with only the additions, each under its existing
  path (`{"tree":[]}` = nothing needed). `materializeTaxonomy` is ADD-ONLY, so an incremental pass
  can never rename, move, re-describe or delete an existing category, and it merges a
  near-duplicate sibling of any origin (`findMergeTarget`). Pass 2 (`src/categorize/prompt.ts`,
  Haiku 5.5 by default, or Jev) then files each new bookmark STRICTLY into that fixed tree
  (`resolveExistingPathToLeafId`): filing NEVER creates a category, whatever the method; an
  off-tree path or a bookmark that fits nothing lands in `Uncategorized`. There is no
  reuse-or-create `extend` filing mode any more - do not bring one back. `recategorize` redesigns
  both passes over all stored bookmarks without re-fetching, preserving read state/dates (it
  designs the new taxonomy BEFORE clearing the old one, so a failed LLM call never wipes the DB).
- **Owner categories are never changed by any automated pass.** `categories.origin` is `user`
  (made in the category editor via `createCategory`, or claimed with the row's person toggle,
  `PUT /api/categories/:id/origin`) or `generated` (everything the passes make; every pre-existing
  row migrated as generated). The guarantee lives in code, not only prompts: `getOrCreateCategory`
  never re-describes a user row, `materializeTaxonomy` merges into user
  categories via `findMergeTarget` (exact sibling, near-duplicate `nameKey` sibling, a re-rooted
  unique owner name at the TOP of a path, or an owner ROOT minted deeper - never a deeper owner
  node from a deeper segment), the strict resolver rescues a wrong-prefix path that names an owner
  category (`resolveViaOwnerAnchor`), and `recategorize` uses `clearGeneratedCategories`, which
  keeps user rows, their ancestors (`parent_id` cascades, so an ancestor must survive) and their
  links. Pass 1 is always shown the owner's categories: on a first sync or `recategorize` as the
  ANCHORS of the design (pruned to protected ids for `recategorize`), on a later sync as part of the
  whole fixed tree it grows. Every prompt tree marks user
  rows `[owner]` (`renderTreeForPrompt`); `stripOwnerMarker` removes it wherever a model echoes it.
  Reset library still wipes them (it says "every category").
- **Pass 1 is sized against the taxonomy model's context window** (issue #109,
  `src/categorize/taxonomy-budget.ts`). The window comes from the provider catalog that already
  exists (`describe('taxonomy').contextWindow`, else the client's `contextWindow()` catalog read -
  `taxonomyContextWindow` in `build.ts`), never a hand-kept map; an unknown model gets the modest
  `DEFAULT_TAXONOMY_CONTEXT_WINDOW`. A prompt within 75% of the window (`chars/4`) is the ONE
  byte-identical call it always was; past it, `LlmTaxonomyDesigner` designs the fewest fitting
  batches and a reconciliation call (`buildReconcilePrompt`) merges them. Every designer is built
  through `buildTaxonomyDesigner`, so no caller sizes differently; any batch or merge failure
  (including an empty tree) throws, which keeps `recategorize`'s design-before-clear safety.
- **Secrets resolve through a layered credential chain** (`src/creds/resolve.ts`,
  `CredentialStore`): process env (tier 1, unchanged - `av inject` is one example among several,
  never a requirement) -> a gitignored `.env` in the PACKAGE root -> the OS keychain via the
  platform CLI (`security` / `secret-tool` / `cmdkey`) -> an owner-only (`chmod 600`)
  `~/.config/x-bookmarks-organizer/credentials.json`. First hit wins. "Project root" means
  `PACKAGE_ROOT` (`src/paths.ts`), NEVER `process.cwd()` - a `.env` in whatever directory `xbo` is
  launched from is not the owner's file (security finding #3); the default `dbPath` and
  `data/eval/` resolve from it for the same reason. `ENV_ONLY_KEYS` (`XBOOKMARKS_CLAUDE_BIN`,
  `XBOOKMARKS_PIAI_BASE_URL`) skip tiers 2-4 entirely: they choose what program runs as the owner
  and where prompts go, so no file may set them - a new key with that power belongs in that set. A
  group/world-readable `.env` is still READ (a fresh `cp .env.example .env` is `0644`) but warned
  about at startup and as `/api/setup` `credentials.dotenvExposure` (Settings + first run). `loadConfig` and
  `createLlmFactory` both take an optional `CredentialStore`; omitting it keeps behavior
  byte-identical to env-only, which is what every test that injects a fake `env` relies on. Never
  read a *committed* file, never log or surface a resolved `value` (only its `source` is safe to
  show). The X refresh token is persisted in the (gitignored) SQLite DB via `run_state` - a
  separate, older exception to "nothing written to disk," not part of this chain.
- **Incremental detection is by DB membership, not post date.** `collectNewBookmarks`
  (`src/ingest.ts`) pages the bookmark timeline newest-first and stops at the first already-stored
  `post_id`. Old posts can be freshly bookmarked, so post `created_at` must never be the signal.
- **Batches are stored atomically** (`Database.storeCategorizedBatch`): a bookmark is only marked
  "seen" once it is stored with its categories, so interrupted runs retry cleanly.

## LLM provider abstraction (`src/llm/`)

Every LLM feature depends on the narrow, provider-agnostic port `LlmRunner`
(`src/categorize/llm.ts`) - `(prompt) => Promise<string>` - which is why `Categorizer`,
`LlmTaxonomyDesigner` and `LlmSummaryGenerator` contain zero provider-specific code and their tests
inject a plain fake function. Behind it: `types.ts` (the rich `LlmClient` an adapter implements,
plus `ProviderDefinition`), `registry.ts` (static `registerProvider`/`getProvider`), `factory.ts`
(`createLlmFactory(config, env)` -> `forRole`/`check`/`describe`), `runner.ts` (`toRunner(client)`,
the bridge to `LlmRunner`) and `providers/` (adapters, registered in `providers/index.ts`).

Roles are `taxonomy | assignment | summary | chat`; resolution is per-role override -> global
override -> the provider's own `suggestedFor` suggestion, so the Opus-pass-1 / Haiku-pass-2
economics stay expressible. `XBOOKMARKS_LLM_PROVIDER` selects the provider for every role (default
`claude-cli`; also `pi-ai`) and `XBOOKMARKS_{TAXONOMY,ASSIGNMENT,SUMMARY,CHAT}_PROVIDER` one role's;
an unknown id fails with the list of ids that exist. `check(cfg, { model })` receives the role's
resolved model, and `billingFor(model)` / `ProviderModel.contextWindow` let a provider whose models
differ say so - `describe(role)` surfaces both (the context window is what #109 sizes against). Model names and effort levels
are **provider-specific**: `config.ts` reads them, the adapter validates them (that is where
`VALID_EFFORTS` lives), and a provider that lacks a capability ignores the param rather than
failing. Adapters never read `process.env` - they are handed a `ResolvedProviderConfig.get(key)`,
which is also the offline test seam (`createLlmFactory(config, env)`).

Two things the `claude-cli` adapter must keep doing. It spawns **hardened** -
`--safe-mode --tools "" --max-turns 1` - which is what stops the CWD's own `CLAUDE.md`/`AGENTS.md`
from landing inside every categorization prompt and closes the path from attacker-authored bookmark
text to the filesystem (~29.7k -> ~3.9k tokens per call, no behavior loss). And its `check()` is
"does the `claude` binary resolve and run", **never** "is `CLAUDE_CODE_OAUTH_TOKEN` set" - a CLI
logged in interactively needs no token, and keying availability on the token is the false negative
that disabled the Summarize button (issue #35). Availability drives both the categorization
preflight and the viewer's `/api/summary-status`; a provider that is available but whose call then
fails keeps the button **enabled** and surfaces the adapter's redacted, actionable message in the
modal. Adapter tests point `XBOOKMARKS_CLAUDE_BIN` at a throwaway stub script, so the whole seam is
exercised end to end with no network and no subscription usage.

## The pi-ai provider (`src/llm/providers/pi-ai.ts`, issue #70)

One SDK (`@earendil-works/pi-ai`, pinned EXACTLY - pre-1.0, minors break) for ~18 plain-API-key
upstreams (Anthropic, OpenAI, Google, xAI, the OpenRouter/OpenCode/Vercel/Together/Fireworks/HF
gateways, ...) plus a local OpenAI-compatible endpoint. The upstream table is
`src/llm/providers/pi-upstreams.ts` - ONE row per upstream (label, kind, key name, a lazy `load` of
pi's provider module); its header lists what is deliberately NOT wired (IAM/account-id/OAuth
providers, `radius`'s network-fetched catalog) and why. A model id is `<upstream>/<pi model id>`;
the upstream decides the key (`resolveUpstreamKey`, per upstream, through the credential chain -
pi's own auth resolution is never used, an explicit `apiKey` is passed on every call) and the
billing (`per-token`, or `local`). Plain completions, no tools, so none of `claude-cli`'s hardening
applies. pi ships ESM-only with an `import`-only `exports` map, so it is loaded with a real dynamic
`import()` - which is why `tsconfig.json` is `module: Node20` / `moduleResolution: Node16`
(CommonJS output; `import()` is preserved and subpath types resolve). **Each upstream's provider
module (and catalog) is imported ON DEMAND** (`ensureUpstream` in `loadPiRuntime`) - never pi's
`providers/all`, so wiring more upstreams costs nothing until one is used.

**The selector browses pi's REAL catalog.** `ProviderDefinition.modelCatalog` (`src/llm/types.ts`)
is a provider's full model list, grouped by `sources`, listed one source at a time; its contract is
a LOCAL read (pi's catalog is static JSON in the package) - no request, no key, no spend -
which `pi-ai.test.ts` enforces by failing any `fetch`. The server lists it through
`src/settings/model-browser.ts` at `GET /api/models?provider=&source=` (503 on a `buildServer(db)`
with no `modelBrowser`), and `PUT /api/settings` checks a pinned model against it
(`verifyCatalogModels`; `validateSettings` alone only checks the `<source>/<model>` SHAPE, because
it is sync and also reads stored documents back). The client is `buildModelPicker` in `app.js` (an
ARIA combobox whose listbox opens IN FLOW so the scrolling panel cannot clip it) over the pure
`XBOCategorization.pickerEntries`/`sourceNotice`/`passProblems`. `CURATED_PI_MODELS` is now only
the RECOMMENDED picks (surfaced first, and the source of `suggestedFor`); `pi-ai.test.ts` still
pins its restated numbers against the installed catalog, so re-check on every pi bump.
**A pi bump can RETIRE a model a saved setting still names** (1.5.0 dropped e.g.
`openai/gpt-5.2-chat-latest`); the save-time check ran against the old catalog, so it cannot catch
that. Never switch it for the owner: the picker marks it (`isUnlisted` -> `<pass>ModelUnlisted` ->
`passProblems`, blocks Save), and every run's preflight (sync, find, recategorize) refuses it by
name through `requireCatalogModels`/`retiredModelProblem` in `model-browser.ts` before the
provider's own `check()`. A new job that runs a pass must call it too.
`@earendil-works/pi-telemetry` is type contracts + no-op/in-memory contexts, never
imported at runtime by pi-ai - inert. Tests use a fake `PiRuntime` (`createPiAiProvider(load)`)
and one real-SDK round trip against a localhost stub server; never a hosted API.

Settings store a provider PER PASS (`taxonomyProvider`/`assignmentProvider`, legacy `provider` read
as both); applying them sets `roles.{taxonomy,assignment}.provider` and leaves `defaultProvider`
(summaries, chat) alone. On the CLI an env-claimed provider also drops the stored model for that
pass, since a model id belongs to its provider. `reportCategorizerBilling` prints BOTH passes.

**`claude-cli` and `pi-claude-subscription` share ONE dynamic Claude catalog**
(`src/llm/providers/anthropic-catalog.ts`), instead of each hardcoding its own three models. The
`claude` CLI documents no way to enumerate its own models (`claude --help` only takes an alias or a
full snapshot name for `--model`, and the installed binary is a single compiled executable with no
model manifest to read), so both providers read pi's Anthropic catalog through the same
`modelCatalog` mechanism the pi upstreams use - free, static, local, no spend. A model id from
either is `anthropic/<pi model id>` (the `<source>/<model>` shape `sourceOfModel` requires), and
`parseAnthropicModelId` strips that prefix back off before the id is actually used - tolerating a
legacy unprefixed id too, so an old stored document or an `XBOOKMARKS_*_MODEL` env var still runs.
**`claude-cli` runs the CLI with exactly that stripped id via `--model`** - never the source-prefixed
form - which is what keeps every catalog id CLI-runnable. `curatedAnthropicModels`/
`buildAnthropicModelCatalog` take a `billingNote` + optional `requiresKey` so the two providers'
hint text differs (subscription via the local CLI vs. via pi, which needs `CLAUDE_CODE_OAUTH_TOKEN`)
while sharing everything else. `claude-cli.ts`'s own `redactError` moved to
`src/llm/providers/redact.ts` so `pi-ai.ts` (which `anthropic-catalog.ts` depends on for
`CURATED_PI_MODELS`/`PiRuntime`) never has to import `claude-cli.ts` back - avoiding a cycle.

**The categorization settings form disables Save for anything that cannot actually run, including a
missing key** (`XBOCategorization.hasSaveBlocker`/`passProblems` in `categorization.js`, wired in
`app.js`'s `updateFormNote`): the same `blocksSave` computation the note text already used is also
what flips `settingsSaveBtn.disabled`, with `aria-describedby` pointing at the note while disabled.
This is a REVERSAL of the original #120 behavior ("a missing key never blocks Save, only a
genuinely invalid selection does") - the owner used it and asked for the opposite: a chosen
provider/source whose required credential `/api/setup`'s `credentials.providerKeys` reports absent
now blocks Save exactly like an incomplete model choice does. `claude-cli` has no credential-chain
key (issue #35), so it cannot be judged by `providerKeys` at all - its own signal is
`credentials.providerAvailability['claude-cli']`, sourced from the SAME `check()` the summary
preflight trusts ("does the binary resolve and run", never a token's presence) via the injectable
`ServerOptions.claudeCliCheck` (undefined - the default for every test-built `buildServer(db)` -
reports it always available and spawns nothing; `cmdServe` wires the real provider `check()`,
cached ~5s server-side since `/api/setup` is polled every 2s during first-run's X-auth wait). Both
maps are threaded through every `passProblems`/`hasSaveBlocker` call site (`updateFormNote`,
`saveCategorization`) - passing `{}` for either reads everything it covers as unusable, so never do
that with real data available. Re-enabling after a save attempt re-derives from the current
selection rather than forcing it back on, so a selection the SERVER rejects (the async
`verifyCatalogModels` check the client cannot run live) does not read as clickable again for no
reason.

**Save is ALSO disabled when the selection is byte-identical to the saved configuration**
(`XBOCategorization.isUnchanged`, composed into `passProblems`/`hasSaveBlocker` as one more
`blocksSave` entry, issue #122) - a save that would change nothing is no more useful than one the
server would reject, so this is additive to the missing-key/invalid-selection reasons above, never
a replacement. `isUnchanged` runs BOTH sides (the live form's `getValues()` and the saved document,
read through the same `passProvider` per-pass fallback) through `toPayload` before comparing, so the
"no changes" reason can never disagree with what a save would actually persist. `updateFormNote`
and `hasSaveBlocker` take the baseline as an explicit trailing `savedSettings` argument
(`setupState.settings`) - omitting it (the setup dialog and first-run flow, which have no notion of
"already saved") never triggers this reason, only the settings-popover call sites pass it. On a
SUCCESSFUL `PUT /api/settings`, `initCategorizationSettings`'s click handler closes the Settings
popover (`setPopoverOpen(..., false)`, the same function Escape uses) and confirms through the
existing `showToast` system rather than the inline `settings-save-status` line, which now serves
error text alone; `saveCategorization` already updates `setupState.settings` to the response before
the handler's `finally` calls `updateFormNote` again, which is what makes Save read disabled the
moment the panel reopens - no separate "mark baseline" step. A FAILED save never closes the panel,
never clears the owner's selection, and leaves `settings-save-status` showing the server's message.
The "unchanged" reason is SILENT (`silent: true` on that one `passProblems` entry) - the owner found
the "No changes to save." text ugly and pointless, so `updateFormNote` filters it out of the visible
note (a plain disabled button, and no `aria-describedby`, is enough) while it still counts toward
`hasSaveBlocker`/`blocksSave` exactly as before. The missing-key/unavailable-provider/invalid-choice
reasons above are unaffected and stay visible - `silent` is that one reason's own flag, not a general
"blocks but doesn't explain" mode.

**Phase 2 is ONE combined "Filing method" selector, not a method dropdown plus a separately-hideable
provider dropdown** (bug fix: choosing an LLM provider for phase 2 used to leave `categorizer` on
`typesafe`, so Jev silently ran instead - see the `buildCategorizers` paragraph above).
`categorization.js`'s `filingOptions`/`filingSelection`/`applyFilingSelection` are the pure mapping:
the ONE select's options are Jev followed by every catalog provider (`filingOptions`), its value is
derived from a settings document by `filingSelection` (`'typesafe'`, or the saved
`assignmentProvider`), and picking a value applies BOTH `categorizer` and `assignmentProvider`
together via `applyFilingSelection` - so the two settings fields can no longer be set independently
and can never disagree. In `app.js`'s `createCategorizationForm`, the old `assignmentProvider` field
still exists as an internal (never-appended) `<select>` that drives the Filing model/source picker;
the owner moves it only by picking a provider in the combined selector.

**Jev calls no language model, so while it files there is NO language-model field in Phase 2**
(PR #135 added a visible "Jev's fallback language model"; it is gone with the fallback itself). Its
old `fallbackProvider`/`fallbackModel` settings are ignored by `validateSettings` and so dropped on
the next save; `writeSettings`/`toPayload` save only the fields the chosen method reads, so no
stored field is ever one the owner cannot see. The sync preflight (`createSyncPreflight`, also run
by `POST /api/sync` BEFORE the paid confirmation) checks exactly `syncPassSettings(config)` - pass 1
always, the filing model only when a language model files - and a failed check names the Settings
field (`requirePassSettings`). Any save adopts the stored document into every form
(`adoptSavedSettings`), and closing Settings drops its unsaved edits, so the landing and the panel
always show the same thing.

## Assignment-pass categorizers (`XBOOKMARKS_CATEGORIZER`, issue #61)

Pass 2 (filing a bookmark into the existing tree) has TWO implementations behind the one
`BatchCategorizer` interface (`src/categorize/llm.ts`), selected by `XBOOKMARKS_CATEGORIZER`
(default `claude-cli`). This is deliberately NOT `XBOOKMARKS_LLM_PROVIDER`: TypeSafe/Jev takes no
prompt and returns no text, so it cannot implement `LlmClient`, and it must never become selectable
for the `summary`/`chat` roles. `src/ingest.ts` is untouched by the choice - it already injects the
seam, which is the whole reason this fit. **Pass 1 (taxonomy design) is always the LLM**; Jev
invents no labels, so it structurally cannot do that pass - and never has to, since pass 1 adds
every category the new bookmarks need before pass 2 runs.

**`buildFilingCategorizer` (`src/categorize/build.ts`, used by `buildCategorizers` and Find)
decides the METHOD first, and the `assignmentProvider`/`assignmentModel` settings matter ONLY when
that method is the LLM one** - once `config.categorizer === 'typesafe'` nothing runs on the
assignment role at all (`syncLlmRoles`), so it is never checked, billed or called. A bug (fixed alongside the phase-2 UI below) let the owner pick an
LLM provider for phase 2 while the method was still Jev, so the chosen provider silently never ran.
The fix is UI-only - `buildCategorizers` itself was already correct for a self-consistent settings
document - but any new phase-2 UI must keep it impossible to leave the method and the provider
disagreeing; see the settings-form paragraph below.

`typesafe` (`src/categorize/typesafe/`) is PAID per token and opt-in only: `buildCategorizers`
(`src/index.ts`) calls `requireTypeSafeCredentials` before constructing anything, and
`reportCategorizerBilling` prints the `Billing='per-token'` line every run. Three files, and the
split matters: `walk.ts` is a PURE beam search over sibling levels (`(levels, askFn) => scored
paths`) with zero SDK/DB/network dependency - the path is built in code from real DB node ids, so
off-tree paths are structurally impossible and `maxDepth` is a loop bound rather than a plea in a
prompt; `client.ts` wraps `@typesafe-ai/sdk`, mapping one `Choice` per level (siblings as labels,
node `description` as `criteria`) and batching the whole beam frontier into ONE `systemOne` call;
`categorizer.ts` reads the real tree from the DB and returns the same `Assignment[]` as the LLM.
Multi-label falls out of the beam: every path clearing `multiLabelThreshold` is kept (a path that is
only a PREFIX of a deeper keeper is dropped). Low confidence stops the descent at the last confident
ancestor instead of the flat `Uncategorized` dump; a bookmark that fits nothing anywhere is
`unresolved`, left unassigned, and `makeResolver` files it `Uncategorized`. Jev has no LLM
fallback: a Jev sync makes no filing call to any language model (`sync-job.test.ts`'s end-to-end
test with a recording stub `claude` pins that).

Tests are entirely offline and must stay that way: `walk.test.ts` drives the algorithm with a fake
`askFn`, `client.test.ts` drives the REAL SDK through its injectable `Fetch`, and
`integration.test.ts` runs the REAL `runIngest` against a local `http` server standing in for the
API. Never let a test reach `api.typesafe.ai`, and never create an account or run a real call to
validate a change here.

**Category nodes carry a nullable `description`** (same issue). Pass 1's prompt now asks for a
one-line gloss per node - no extra LLM call, it already writes the tree - parsed by
`normalizeNodes` and stored via the `PRAGMA table_info`-guarded `CATEGORIES_ADDED_COLUMNS`
migration. `getOrCreateCategory` only ever FILLS IN a missing description, never overwrites or
clears one, so a node without one gains it on a later design while a real one survives. It feeds
Jev's `Choice.criteria` AND `renderTreeForPrompt` (every prompt's tree); every consumer must
tolerate `null` (any node predating the column).

## In-app sync + durable categorization settings (issue #71)

The viewer does the whole job now - no terminal. Three pieces, none of which duplicate the CLI:

- **`src/settings/`** - `catalog.ts` builds the choosable methods/providers/models/efforts FROM
  the provider registry (`listProviders()`), so registering a provider (#70) puts it in the
  dropdowns with no change here; its shape mirrors fixowl's `AGENT_MODEL_CATALOG`
  (models with a one-line hint + ascending `efforts`), which is why `ProviderDefinition` gained
  `efforts` and `ProviderModel` gained `description`. `settings.ts` validates a choice against
  that catalog (fixowl's `validateModelEffort` analog: one actionable sentence per problem,
  naming what IS available), persists it in `run_state` under `app_settings` - durable,
  server-side, readable by the process that does the spending, which `localStorage` is none of -
  and maps it onto `Config` with `applySettingsToConfig`. A model left undefined means
  "the provider's suggestion", which is what keeps the Opus-pass-1 / Haiku-pass-2 split alive for
  an owner who never opens a dropdown.
- **`src/web/sync.ts` + `sync-job.ts`** - `SyncRunner` holds ONE run at a time (a second start is
  409, never queued: two ingests would race on the same "already seen" set) and records the
  ingest's own logger lines verbatim as progress. `createSyncJob` is `cmdRun` reassembled from the
  same pieces, with `connect`/`buildCategorizers`/`ingest` as the offline test seams; it re-reads
  the settings on EVERY run, so a change in the panel needs no restart.
- **Server surface** - `GET /api/setup` (the one round trip the setup flow and the Settings panel
  need: `bookmarkCount`, `configured`, `settings`, `catalog`, credential PRESENCE + source but
  never a value, X connection, sync availability + status), `PUT /api/settings`, `POST /api/sync`
  (202, returns at once) / `GET /api/sync` (polled), and `POST /api/x-login` - the one-time OAuth
  consent, started in the background because it blocks on a human approving a page in another tab.
  Every one of these degrades (503 + an actionable reason) on a viewer built without the wiring,
  which is what keeps `buildServer(db)` usable in tests.

**Precedence is deliberately asymmetric** (`applySettingsToConfig`'s `env` argument): the viewer
passes no env, so the SAVED choice wins - a stray `XBOOKMARKS_CATEGORIZER=typesafe` in the shell
that launched `serve` must never bill per token while the panel reads "Claude model". The CLI
passes `process.env`, so an explicitly exported variable still wins there. `reportCategorizerBilling`
now writes into the sync's progress stream too, so the paid path still announces itself every run.

Frontend: `src/web/public/categorization.js` (`XBOCategorization`) is the pure, unit-tested half -
which fields a method uses, what "Recommended" resolves to, the blocker sentences, the progress
line - in the same DOM-free style as `tree-counts.js`. `app.js` owns only the markup: one
`createCategorizationForm` builder mounted twice (the setup dialog and the Settings panel), the
`.toolbar` row (the `role="tablist"` filter bar plus the Sync control, which never shrinks and goes
icon-only under 560px), the `.sync-progress` strip under it (running/done/error, carried by an icon
AND the text, with the full log behind a `<details>`), and the three-step setup dialog an empty
library opens into. The guided flow reopens on a blocked Sync ONLY when the blocker is the missing
authorization (`needsAuthorizationOnly`) - a missing credential is fixed outside the app, so
repeating its message inside the dialog would be noise.

**The never-synced landing (`bookmarkCount === 0`) carries a missing-credentials alert.** Pure
derivation in `src/web/public/missing-credentials.js` (`XBOMissingCredentials.missingCredentialsAlert`,
DOM-free, unit-tested like `categorization.js`): reads the same `/api/setup` `credentials.*.present`
flags, scoped to exactly the three it reports (`xClientId`, `xClientSecret`, `typesafeApiKey` - the
Claude provider check is a separate availability check, not a `/api/setup` credential row, so it is
never one of these three). Only an actually-missing credential is ever listed. `kind` is `'blocking'`
the instant either X key is missing (sync cannot run) and `'optional'` only when both X keys are
present and just the TypeSafe key is absent - which must read as an enhancement, never an error;
nothing missing yields `null` (no fabricated "ready to sync" list). `app.js`'s `buildFirstRun` /
`updateFirstRun` render it (`role="status"`, icon + text badge - never color alone - `--color-danger*`
for blocking, `--color-accent*` for optional, matching `.sync-progress`'s own tint choices) and it is
removed with the rest of `firstRunEl` the moment a sync populates the library.

## Frontend

`npm run lint` covers `src/web/public/**/*.js` as well as the TypeScript (`eslint.config.js`;
`vendor/` is excluded as third-party). `no-undef` is the load-bearing rule there: `tsc` never sees
these plain `<script>` files, so nothing else notices a call to a function that has been deleted -
which is exactly how `releaseOrphanPanes` outlived its own removal and broke the post-ranking and
sort-change refreshes (issue #91). A module published as a bare global rather than under `XBO*`
(only `renderSummaryMarkdown`) must be declared in that config's `globals`.

Before editing anything under `src/web/public/`, follow the `building-frontends` skill and make its
checker pass:
`python3 ~/.claude/skills/building-frontends/scripts/check_frontend.py src/web/public/*` must be PASS.
All colors/spacing are CSS custom properties in `styles.css`; consume `var(--token)`, never raw
literals in component rules. The viewer is an app shell: a sticky top bar, a full-width filter tab
bar under it, a category column that the content shrinks to make room for (it overlays the content
only on narrow screens),
and an independently scrolling content pane; keep tree labels wrapping inside the sidebar (flex
children need `min-width: 0`) so counts never overflow.

**Every persisted piece of state that is VISIBLE at first paint is applied by the inline
`#xbo-preboot` script**, the first element inside `<body>` (issue #104). All the `<script>`s are
`defer`red, so anything they apply lands after the page has painted: a CLOSED sidebar rendered open
for a frame and snapped shut, and a stored theme that disagreed with the system one flashed the
wrong way. It applies `data-theme` (`<html>`), `data-sidebar`, `data-tree-colors` and
`--sidebar-width`, each read in a try/catch. It is the ONLY place those keys and defaults are
duplicated - `theme.js` / `sidebar-state.js` / `tree-color.js` / `sidebar-width.js` stay the source
of truth - and `preboot.test.ts` pulls the script out of `index.html` and EXECUTES it against those
modules, so a key typo or a flipped default fails a test rather than shipping. Anything that only
styles content fetched later (`--post-scale`, which sizes `.bookmark-card`) does NOT belong here:
there is nothing on screen yet for it to flash. Put new visible-at-load state in this block, not
just in `app.js`. **It also decides whether a reload will RESTORE a view**: when `view-persist.js`'s
saved selection names a category or `assistant-lists.js` has an open list, it sets
`body[data-restoring]`, which CSS turns into a `.state-restoring` spinner in place of the static
"Nothing selected yet" landing and the "Select a category" prompt; `app.js`'s `restoreLastView`
clears it (`endViewRestore`) once the restore settles, so the landing only ever shows when there is
nothing to restore. The `#toolbar` (tabs) ships `hidden` for the same reason.
**It also suppresses MOTION for that first frame** (issue #100): it sets
`data-preboot` on `<html>`, a blanket `transition: none !important; animation: none !important`
in `styles.css`, which `app.js` clears after two `requestAnimationFrame`s (scheduled FIRST in its
IIFE, so a later throw cannot leave the page motionless). Applying the state before the paint was
not enough on its own - the `.viewer` grid track and the drawer's transform still animated INTO it
on every reload. A phone reload that will restore a category also closes the drawer up front in
`restoreLastView` (`silent`, before `loadTree`) rather than letting `selectCategory`'s
auto-dismiss play the whole close once the tree has loaded.

The **top bar** (issues #53/#37/#42/#65) is one sticky row in three flex regions: the animated
categories-menu toggle (left), the selected category's title + counts on ONE line (center), and
`search | theme | ranking | sync | settings gear` (right). The category-colors toggle now lives beside the sidebar's "Categories" heading, and the last-synced time + Sync button live in the sync popover (the icon left of the gear; same panel style as settings), not the bar or tab row. The read-state filter LEFT this bar in #65 - it
is now the tab bar below (see next paragraph). There is no explanatory blurb and no second header
inside the content pane - `#content-title`/`#content-count` live in the bar. Equal `flex: 1 1 0`
flanks are what centers the middle region; the center is `flex: 0 1 auto` with
`min-width: 0`, and `.topbar-right` carries a `min-width: min-content` floor so the controls are
never squeezed. The title's ancestor crumb is a separate span capped at `max-width: 40%` (and
hidden under 560px) so a deep path ellipsizes the CRUMB, never the leaf - weighting `flex-shrink`
instead was tried and still clipped the leaf while the crumb had room left to give. **Under 560px the bar is TWO rows** (issue #100): the icon controls keep the top row and `.topbar-center` takes a full-width second one (`order: 1; flex: 1 0 100%`), because six icons left ~110px for the title on a 390px phone. `--header-height` is REDEFINED in that media query rather than letting the bar grow on its own - the fixed drawer, its scrim, the first-run scrim and every popover hang off `--header-offset`, so the bar's real height has to stay the value they read. The crumb is no longer dropped there (it has its own row now; the 40% cap still saves the leaf). Every popover at that width spans the viewport's gutters (`position: fixed`) instead of anchoring to its own icon, which stopped fitting once ranking's icon was no longer the rightmost.

The title is a **clickable breadcrumb**: every segment selects that category through
`selectCategoryById`, which drives the SIDEBAR's own button (expanding its ancestors first) rather
than duplicating selection - the tree button is what owns `aria-current`. Which segments show is
decided in the pure `breadcrumb.js` (`XBOBreadcrumb`): a path of up to 3 renders inline, a deeper
one collapses its middle into ONE `…` control whose hidden ancestors it hands back, and `app.js`
opens those in `#crumb-menu` (a `role="menu"` with arrow keys, Home/End, and Escape returning focus
to the `…`). The menu is a SIBLING of `#content-title`, never a child: the title clips its overflow
to stay on one line and would clip the popover with it. Everything except the open category lives
inside `.topbar-crumb`, so the cap and the <=560px hide still apply and the leaf always survives.

The **filter tab bar** (issue #65) is a row of four tabs - Unread / Read / All / Favorites -
directly under the top bar, inside `.main-column` (a flex column holding the toolbar above the
scrolling `.content`), so it spans the viewport with the drawer closed and SHRINKS with the column
when the drawer pushes it. It sits in a `.toolbar` flex parent (the Sync control left it for the top-bar sync popover). The tablist
is a real one: roving tabindex, arrow keys + Home/End, `#bookmark-list` is its one `tabpanel` and
its `aria-labelledby` follows the active tab (`renderFilterTabs` in `app.js`). The active tab is
marked by an underline AND a color, never color alone.

The bar belongs to a SELECTED CATEGORY and is ABSENT otherwise (PR #95, reversing #65's
"always visible"): the four tabs are views OF one category, so the never-synced first run and the
"Select a category" state show no bar at all rather than a zeroed one. `updateToolbarVisibility`
in `app.js` hides the whole `.toolbar` ROW (not just the tablist - a bare row still paints its
border), clears the badges on the way out, and takes `role="tabpanel"`/`aria-labelledby` off
`#bookmark-list` with it, because a panel whose tablist is off screen is a role promise the page
cannot keep. The decision itself is the pure `XBOCategorization.showFilterTabs`. This is also the
fix for a **Reset** leaving the old category's count badges frozen on screen: a reset returns the
app to the first run, so the bar and its numbers go with it.

**A sync scrims the first-run view** (#95). A run takes minutes and cannot be interrupted,
so while one is active the get-started view sits behind `.first-run-scrim`: `position: fixed` off
`--header-offset` at `--z-backdrop`, exactly like the drawer's own scrim, which is what leaves the
top bar, the drawer and the progress strip (raised to `--z-sidebar` for this) usable above it.
`.first-run-body` is made `inert` from JS, so nothing behind the scrim can be tabbed to or pressed
a second time, and focus moves to the strip on the way in. It is driven by
`firstRunEl.dataset.syncing`, which `updateFirstRun` sets from `syncIsRunning()`; `markSyncRunning`
exists so an accepted run reaches that status at once instead of a poll interval later.

The **category sidebar RESIZES the two columns on wide screens** (issues #65, #78, #86): at
`min-width: 821px` `body` is a two-column grid - the sidebar track, then `.viewer` (top bar + tab
bar + posts, one unit) - and opening transitions the ONE declaration
`grid-template-columns: 0 minmax(0, 1fr)` -> `var(--sidebar-width) minmax(0, 1fr)`. The sidebar
grows while the content column gives up exactly that width, out of a single interpolation, so the
two can never drift apart. `app.js` only sets the `data-sidebar` body attribute; there is no
keyframe to start or clean up. See the "App body / sidebar" block in `styles.css` (authoritative).
Do NOT go back to sliding the whole `.viewer` with a transform FLIP (the #78 `playViewerSlide` /
`viewer-slide-*` approach, removed in #86): it translates the top bar and tab bar off-screen behind
`body`'s `overflow: hidden`, which reads as the entire app re-rendering as one block - the owner
rejected it on sight.
Resizing a column IS a layout animation, and the reason #78 avoided one is real: relayouting a
container that owns embedded tweets re-lays-out every iframe per frame. Two things, both
load-bearing, stop that here. `.sidebar-inner` is held at the FULL `--sidebar-width` and anchored to
the track's right edge, so the shrinking track only CLIPS it and no tree label or count ever
rewraps. And the posts live in `.content-inner`, a fixed `--content-measure` block with auto
margins, so a card's width is CONSTANT through the whole run - only the empty space around it
changes, and an iframe whose box never changes size is never re-laid-out (`.bookmark-card` also
carries `contain: layout`). Measured on the dev seed with 55 cards and a live X embed mounted:
zero frames over 20ms in either direction, and the embed's width identical on every frame. Keep
both properties if you touch this. (Animatable grid tracks: Firefox 66+, Chrome/Edge 107+,
Safari 16.1+; the track count never changes, which is what keeps the two lists interpolable.)
At `<=820px` it remains the FIXED overlay drawer with its scrim and auto-dismiss-on-pick, sliding on
transform; the viewer never moves and never resizes. There it is the FULL viewport width since
issue #100 (`width: 100%`, overriding the base `min(88vw, var(--sidebar-width))`): a nested
category name in a ~272px panel wrapped over three or four lines beside its counts. The scrim is
unchanged (covered while open, and what fades the content back in), and every way OUT is still
above the drawer - the bar's toggle, Escape, and picking a category.
**The column's right edge is drag-resizable** (issue #99): `#sidebar-resizer` is a real ARIA window
splitter (`role="separator"`, focusable, arrow keys / PageUp-Down / Home-End, `aria-valuenow` in
pixels) that writes `--sidebar-width` onto `:root`. Because that is the ONE token the wide track,
the narrow drawer's `min(88vw, …)` and `.sidebar-inner` all hang off, both modes and the #86
open/close interpolation follow it with no extra wiring. Bounds + guarded persistence are the pure
`sidebar-width.js` (`XBOSidebarWidth`); the ceiling is chosen so the viewer column still fits
`--content-measure` on a laptop, which is what keeps a resize from re-laying-out the X embeds.
During a drag `body[data-resizing="sidebar"]` suppresses the grid transition (the column must track
the pointer, not ease after it) and the width is persisted ONCE on pointerup, not per frame. The
splitter sits INSIDE the sidebar's end padding (wider than it), so it covers no tree row; the
padding is named (`--sidebar-pad-start`/`-end` on `.sidebar-inner`) so a full-bleed child - the
menu's rows, a page's sticky header - cancels exactly it. The column's right-edge divider is a
`.sidebar::after` layer stacked ABOVE the content: as an inset box-shadow it painted under every
descendant, and the sticky header's surface hid it (the "white edge"). Hidden at `<=820px`: an
overlay drawer has no second column to hand width back to. A
closed drawer gets `inert` from JS (not just an off-screen transform) so it leaves the tab order.
The empty-state prompts (`[data-open-categories]`: the landing card and the top-bar "Select a
category" button) open it through the same `setCollapsed`.
`--header-offset` (the bar's real outer height, safe-area included) is what the narrow fixed drawer
and its scrim hang off - keep them on that token. `--z-header` sits ABOVE `--z-sidebar` so the
settings popover, which is a child of the bar, is not painted over by the drawer.

Every popover's primary action - Sync and Reset library (sync panel), Rank now (rank panel) and
the settings panel's Save - is cut to ONE size through the shared `.panel-action` class (issues
#90, #99); they sit in three different panels, so without that they drift apart again. Since #99
that size is the PANEL's width (`width: 100%`), which is why there is no longer a
`--panel-action-width` to keep in step with the longest label - only `--panel-action-height`
remains. Save's status still stacks UNDER it rather than beside it, so a long "why it failed"
message cannot squeeze the button.

**The sidebar is a drill-down too, in its OWN style** (not Settings'): a menu of two large
edge-to-edge icon rows split by hairlines - Categories, then Lists (the MCP result lists, with the unviewed count) - and one page each
with a Back chevron (`initSidebarNav`/`showSidebarPage` in `app.js`, pure half `sidebar-nav.js`).
The open page is `body[data-sidebar-page]`, persisted and applied by `#xbo-preboot`. Escape in a
page goes back only while focus is inside the sidebar. Anything that needs the TREE while another
page is open switches to Categories first: "Select a category", the top-bar search, and a card
drag (which borrows it with `persist: false` and hands the page back after).

The **settings popover** (gear, issue #37) is a **drill-down menu** since issue #142: a root list
of section rows (Post size, Categorization, AI assistants (MCP), each a button ending in a chevron,
with a trailing current value where one is short) and one `.settings-subpage` per section with a
sticky top-left Back and the section title. ONE view is un-hidden at a time (`initSettingsNav` in
`app.js`); Escape in a sub-page goes back one level, a second one closes the panel; Settings always
opens at the root. **Leaving a sub-page runs `releaseSettingsState`, the same cleanup closing
Settings does** (drop unsaved categorization edits, drop a revealed MCP token) - a new section
with transient state must hook in there. A new setting gets its own root row + sub-page, never a
second group on an existing page. Theme and category colors are NOT in it (top bar / sidebar), and
the list's Order moved out to the floating sort selector in #97 (below).
Post size resizes the POST, not the app's chrome - scaling the viewer's own
text was the first cut and is what browser zoom already does. It is one `--post-scale` multiplier
applied as **`zoom` on `.bookmark-card`**: `zoom` and not `transform: scale`, because it scales the
LAYOUT box as well as the rendering (transform leaves the original box behind, so scaled-down cards
strand a gap and scaled-up ones overlap), it re-renders rather than re-rasterizing so text stays
crisp, and Chrome carries it into the cross-origin X embed - the only way to resize a widget X owns,
since its iframe's font cannot be restyled from here. The step range is bounded at both ends and
`post-scale.test.ts` asserts it: small must keep the action row's shortest control a >=24px pointer
target, large must keep the 36rem card inside the 44rem content column. Percentages resolve in the
zoomed coordinate space, so `width: 100%` needs no compensation - a narrow card fills its column at
every step and only its content scales. Steps and their guarded persistence live in `post-scale.js`
(`XBOPostScale`, default **small** since the tab-bar change - the owner's call), the drawer's own
state in `sidebar-state.js` (`XBOSidebarState`), both pure/testable like `theme.js`. Escape closes
the popover and the drawer and returns focus to their triggers; the bar's menu toggle is the ONLY
close control for the drawer (the in-drawer close button was a duplicate and is gone).

A category's posts load lazily in batches (`XBOOKMARKS_PAGE_SIZE`, default 20) via infinite
scroll: `GET /api/categories/:id/bookmarks` takes `filter`/`offset`/`limit` (`filter` is the tab:
`all | unread | read | favorite`) and pages the filtered set server-side
(`db.getBookmarksForCategory` + `getCategoryBookmarkCounts`, which rolls up `total`/`unread`/
`favorite`), so a large category is never shipped or embedded all at once. The client (`app.js`)
drives it with an IntersectionObserver sentinel against the content pane; changing the tab re-pages
from the top. The dense-category seed leaf exists to exercise this.

Switching tabs or categories never reloads a post already loaded anywhere (issues #33, #67): `app.js`
keeps a per-POST pool (`cardPool`, id -> `{bm, card}`) of rendered cards, all MOUNTED in `listRoot`
(detaching/re-attaching an iframe reloads the X embed). A view is only an id list: `paintViewCards`
`hidden`s every card outside it and sequences the rest with inline flex `order` - never move or
`replaceChildren()` cards. `poolPost` reuses the pooled bm+card for a server row, so only genuinely
new posts render and spin; what a re-fetched row is allowed to change on the shared bookmark object,
and what the card must therefore be repainted for, is the pure `XBOFilterCache.foldServerRow` -
read/favorite state (-> `patchCardControls`) AND the ranking score (-> `patchScoreChip`). **Every
field the server can revise after a card is pooled has to be folded there**; a field left out means
the pooled card silently keeps showing pre-change data forever, which was issue #91 (a ranking run
writes only scores, so a just-ranked post kept the chip-less card it was rendered with). `viewCaches` (category -> filter ->
`{ids, bmById, offset, hasMore}`, LRU of `MAX_CACHED_CATEGORIES`) holds paging state only; the pool is
LRU-bounded by `XBOFilterCache.MAX_POOLED_POSTS` (`touchPool`), never evicting on-screen posts. A
Unread/Read/Favorites view of a category whose cached All list is complete is DERIVED locally
(`deriveViewEntry`/`deriveFilterIds`, same server sort) - no fetch. A view mid-fetch is never cached
(`viewReady`). A read/favorite toggle patches the shared card once (`patchCardControls`), a card that
drops out of the live tab is `hidden` (not removed), and `syncCachedViewsOnChange` deletes only the
stale id lists so the next visit re-derives or re-fetches while reusing the pooled cards; a delete
releases the card (`purgeFromCache`). `filter-cache.js` holds the pure, DOM-free half.

**Last view survives a reload** (issue #78, `view-persist.js`, pure + unit-tested): the selection
(category + tab) is in localStorage; a bounded snapshot of the fetched pages is in sessionStorage
(TTL, view-count and byte caps, keyed to the sort order) and is hydrated into `viewCaches` on load so
the reload re-fetches no bookmarks (X embeds re-init regardless). Every place that drops
`viewCaches` (sync, reset, sort change) also calls `clearPersistedViews`; a stored category that no
longer exists falls back to the empty state. A tab switch inside an open category keeps the current
posts on screen (`aria-busy`, dimmed) until the new page lands (`XBOFilterCache.loadingStrategy`) so
no blank frame is painted.

**The snapshot's key is the RESOLVED ordering, so both ends of a reload must resolve the same
way** (issue #104). `persistedSortKey()` is `XBOSortOrder.sortKey(activeSort, activeDir)`, and
`activeSort` is what the pages were FETCHED under - which for a stored "Top score" on a library
with nothing ranked is the recency FALLBACK (`resolveSortOrder`). The save therefore happened under
`recent:desc` while the next load, reading the raw stored choice before `/api/setup` answered,
hydrated under `score:desc`, missed, and re-fetched the whole view - on EVERY refresh. The fix is
`XBOSortOrder.readScoreOrderAvailable`/`writeScoreOrderAvailable`: `updateSortAvailability` records
what the server just said, and `initSortOrder` resolves against that remembered observation. Two
rules follow. The remembered flag is never the owner's CHOICE - `readSortOrder` still holds that
untouched, which is what lets "Top score" return by itself after a rank run - and
`updateSortAvailability` re-resolves from the STORED choice, not from `activeSort`, or a load that
started on the fallback could never climb back. Anything new that keys a cache by the ordering has
to key it by the resolved one too.

**The X embed's loading placeholder carries the post's own author and text** (same issue),
`renderEmbedPreview` in `app.js`, shown as `.embed-loader[data-preview="1"]` with the spinner
alongside and the shimmer suppressed. This deliberately narrows the older "never show raw text that
then pops into the embed" rule: a refresh re-fetches no bookmark but still rebuilds every
cross-origin iframe through X's `widgets.js`, so without it the entire visible experience of a
reload was twenty blank shimmering boxes and it read as a full reload. The preview is `aria-hidden`
(the loader is already a `role="status"`, and the same prose arrives for real moments later - a
screen reader must not hear twenty posts twice) and clamped, so the slot resizes once, not twice.

**A reload does NOT give you a clean client, which makes a stale-cache bug look like a server bug.**
`persistViewSnapshot` runs on `pagehide`/`visibilitychange`, so an unload re-writes whatever
`viewCaches` currently holds - even a snapshot just cleared by hand - and the next load hydrates it
back. Only a new tab (sessionStorage is per-tab) or an expired TTL gives a genuinely cold read. When
debugging "the viewer shows stale data even after a hard refresh", confirm against `curl`ing the API
before suspecting the persist/read path: in issue #91 the server was correct throughout.

**Favorites** (issue #63) mirror read state end to end: a `favorite` column on `bookmarks` added
through the same `PRAGMA table_info`-guarded migration (`BOOKMARKS_ADDED_COLUMNS`),
`Database.setFavorite`, `POST /api/bookmarks/:id/favorite` next to the read POST, the flag on
every listed bookmark, and the `favorite` tab filter. It survives sync (`storeCategorizedBatch` is
`ON CONFLICT(post_id) DO NOTHING`) and `recategorize` (which only rewrites category links). The
sidebar tree counts stay read-state only, so a star never touches them.

A read-state toggle or delete must NEVER reload/re-render the whole sidebar tree (that flickers
and loses scroll + expand-collapse state) - it patches only the affected counters in place. Each
bookmark the viewer serves carries `categoryIds` (its direct category ids, from
`Database.getCategoryIdsForBookmarks`, added in the `/api/categories/:id/bookmarks` response); a
counter update walks each id's ancestor chain and applies a total/unread delta once per
deduplicated affected category (`src/web/public/tree-counts.js`, `applyCountDelta` +
`updateSidebarCounts`/`patchCategoryCountDom` in `app.js`), because a category's rolled-up counts
include all descendants (`assembleTree` in `src/categorize/tree.ts`) and a multi-category bookmark
must not double-adjust a shared ancestor.

**Every category is movable, at any level** (issue #82 did roots; now any depth), from a grip on
EVERY row of the sidebar AND the category editor (hidden while a search filters the sidebar). One
engine in `app.js` (`startTreeDrag`/`hoverTreeDrop`/`commitCategoryMove`) drives both surfaces
(its pointer half, `startRowDrag`, also drives the Lists page's flat reorder - a new draggable
surface supplies a `spec` rather than a second drag loop):
pointer drag with before/after/inside zones, hover-expand, a "can't drop here" cue (danger styling
+ the reason in the ghost); on the focused grip Up/Down reorder, Left moves out of the parent,
Right into the sibling above, Enter (or a press that never became a drag) opens the move picker in
its "category" mode (a "Top level" item, blocked places labelled). A drop or picker move offers
Undo (the same route back to `currentPlace`). ONE route, `PUT /api/categories/:id/position`
`{ parentId | null, index }` (`src/categorize/move.ts`: pure `planCategoryMove` + one-transaction
`moveCategory`), refuses a cycle (400), a move past `XBOOKMARKS_MAX_DEPTH` that also deepens the
tree (400 - `/api/tree` serves `maxDepth`), and a case-insensitive sibling name clash (409). The
client's pure `tree-move.js` (`XBOTreeMove`) mirrors those refusals WORD FOR WORD - keep them in
step. It is an owner action: owner-category protections never block it and `origin` is kept.
**Sibling order** is `categories.position` (NULL = never placed) read through ONE function,
`orderSiblings` in `src/categorize/tree.ts`: placed siblings by position, then the rest by name -
which is where a sync's new category lands (after the owner's arrangement). The root level ALSO
keeps the old name-keyed `run_state` `root_order` mirror, rewritten with every root-level move,
because `recategorize` re-creates generated rows (positions lost) but names survive; a root with
no position ranks by its index there, which is also how a pre-position library keeps its order.

The category tree renders with every node - including
roots - collapsed by default until the owner expands it or a search match forces ancestors open.
Indentation is two tokens, not a literal: `--tree-grip-width` (the drag handle's column, on every
row) and `--tree-indent` (the per-level step).

The per-root tree tint (`tree-color.js`) has a paired on/off toggle, persisted in localStorage
(`readColorEnabled`/`writeColorEnabled`, default **off** - a plain tree - since issue #30) via a
`body[data-tree-colors="on"]` CSS attribute; guard every localStorage access in try/catch (private
mode / blocked storage).

The light/dark theme toggle (`theme.js`'s `readStoredTheme`/`writeTheme`/`effectiveTheme`, wired in
`app.js`'s `initThemeToggle`) sets `data-theme="light"|"dark"` on `<html>`, overriding the
`prefers-color-scheme` media query default until the owner picks explicitly; persisted the same
guarded-localStorage way. The toggle's sun/moon icon visibility is driven purely by CSS keyed off
that same `data-theme` attribute (`:root[data-theme="dark"] .theme-toggle .icon-sun { display:
none; }` and the inverse) rather than JS toggling the SVG's `hidden` property - that property was
observed to silently desync from the attribute in an automated test session, so any per-state
icon/visual swap in this viewer should prefer a CSS attribute selector over JS-driven `hidden`/
`style.display`.

**A card leaving the live view slides out** (#95), and since #99 the slide has a MEANING:
`XBOReadToggle.readExitDirection` sends a post marked read RIGHT (towards the Read tab, which sits
to the right of Unread) and a post marked unread LEFT, back the way it came; `exitTranslate` signs
the travel. Un-starring in Favorites has no neighbouring tab to move towards and keeps the default
rightward dismissal. Either way the card fades, and only then do the posts below FLIP up to close
the gap - `animateCardExit`/`dropCardFromView` in `app.js`. `transform` and
`opacity` only; the gap is closed with a FLIP, never by animating a layout property. Three things
are load-bearing. The card is HIDDEN, never detached, so it stays pooled with its mounted X embeds
(issues #67, #89) - the animation only borrows it on the way out and releases its fill once it is
hidden, so a later reveal in another tab is clean. `commit` (the real bookkeeping: hide, splice,
re-count, re-page) runs exactly ONCE, which is why reduced motion and a browser without the Web
Animations API both fall straight through to today's instant hide. And a FLIP delta measured in
screen pixels is divided by `cardZoom` (the post-size setting applies `zoom`, and an element's own
transform resolves in its zoomed space). `.content` carries `overflow-x: hidden` so the sideways
travel cannot raise a horizontal scrollbar. Delete keeps its instant hide on purpose: its Undo puts
the card back, and an exit animation racing that restore buys nothing.

Every dropdown in the app is a NATIVE `<select>` styled with CSS (#95) - `appearance: none`
plus the chevron its `.select-shell` wrapper draws (`buildField` in `app.js`, `--select-chevron-*`
in `styles.css`). Styling the native control rather than rebuilding it as a listbox is the whole
point: the platform's keyboard contract, type-ahead, screen-reader announcement and phone picker
all keep working and nothing is vendored. `color-scheme` on `:root` is what carries the theme into
the option popup, the one part of a select no stylesheet here can reach.

Every bookmark card renders at the same fixed-width column (`--post-card-measure`, centered) no
matter its post's length - a bug fix from issue #30 after cards had drifted to shrink-wrapping
short posts; the read/unread toggle (`.read-pill`) reserves a `min-width` sized to the wider
"Mark as read" label so toggling it never reflows the row's other controls. Only the unread -> read
direction is spelled out as an ACTION ("Mark as read"); a read post's label is its STATE ("Read"),
not a second action label - an explicit owner correction to issue #54 away from a first draft that
used "Mark as unread" for the read state too. The pill stays clickable either way (clicking "Read"
marks it unread again). The pure `readToggleLabel(read)` in `read-toggle.js` computes the label,
shared between `app.js` and `read-toggle.test.ts` the same way `tree-counts.js` is. The action row's
"Open on X" control was removed in the same change as redundant: the official X embed (and, when it
can't render, its `renderEmbed` text+link fallback "View this post on X") already opens the post on
X, so every card keeps a working click-to-X path without a dedicated button.

**Under 560px that action row wraps to TWO rows** (issue #100): the compact controls plus the bin
on the top row (the bin pushed right by `margin-left: auto`), Summarize + the score chip on a
second line. `.bookmark-actions-left`/`-right` become `display: contents` so `.bookmark-actions`
lays their children out directly (`order` cannot reach across a nested flex container), and the
break is the container's own `::after` - a `flex: 0 0 100%` item whose HEIGHT is the row gap, which
is why the row gap itself is 0. That block is declared at the very END of `styles.css` on purpose:
every rule it overrides is a single-class selector further down the file, so source order is what
decides, and the same block placed up with the top bar's responsive rules lost to them silently.

**The posts follow the light/dark toggle live, and ONE EMBED PER THEME** (issues #89, #90). An X
embed is a cross-origin iframe whose theme is fixed when `createTweet` is called and has no API to
change afterwards, so `applyTheme` cannot re-theme it. #89 rebuilt it; that reloaded the widget on
EVERY toggle, including a toggle back to a theme already seen. A post therefore now holds one
embed per theme, as `.embed-variant` children of its one `.embed-slot`: exactly one visible, the
other hidden but still MOUNTED (detaching an iframe and re-attaching it reloads it, the same reason
the #67 pool never moves a card). So the first time a post is shown in a theme its variant is built
and loads; every toggle back to a theme already seen just reveals the variant that is there -
instant, no `createTweet`, no spinner. `rethemeVisibleEmbeds` carries out the pure
`XBOEmbedTheme.rethemeAction` decision (`skip` | `reveal` | `build`) per card; a HIDDEN pooled card
is skipped until `paintViewCards` reveals it, which re-themes it then, so nothing is ever shown in
the wrong theme and dozens of off-screen widgets are not built for nobody. A variant that settled
on the text+link FALLBACK serves ANY theme (viewer markup, already on the tokens - re-running a
`createTweet` that already failed is pure cost), but only as a last resort: an exact theme match
always wins. Memory is bounded by a SECOND LRU beside the post pool, over
`XBOEmbedTheme.variantKey(postId, theme)` and capped at `MAX_POOLED_EMBEDS`
(`touchVariantPool` in `app.js`, reusing `XBOFilterCache.touchPool`): every card's VISIBLE variant
is protected, so only a cold SPARE is ever released, and dropping the post itself
(`dropFromPool`) releases both. Only a BUILD reserves the slot's height (`min-height`) while it
loads; a reveal needs none. Nothing else about the card - its shell, read/favorite state, `order`,
or any cache entry - is per-theme or touched by a toggle.

Dark mode used to show four **white corners** behind a post: X draws its card rounded inside a
SQUARE iframe whose document canvas is light, and that canvas is cross-origin, so it can only be
CLIPPED. `--radius-embed` (12px, X's own radius) plus `overflow: hidden` on the embed host and the
iframe is that clip; a surface-colored background underneath covers the same corners for an embed
that renders transparent. Do not "fix" this by setting a background ON the iframe - the document
inside paints over it.

Each embed slot (`renderEmbed` in `app.js`) shows a skeleton + spinner immediately and reveals
only the finished result: it renders into a hidden host and swaps to the embed when
`twttr.widgets.createTweet(...)` resolves with an element, or to the text+link fallback when it
resolves `undefined` (deleted/protected), rejects, or a backstop timeout fires - never an infinite
spinner and never a raw-text flash. This runs per card, so lazy-loaded batches get it too. The seed
uses a couple of real public post ids so a live embed appears alongside the fallbacks.

To iterate on the viewer without the owner's private DB, seed a throwaway one and serve it:
`npm run build && npm run seed:dev && XBOOKMARKS_DB_PATH=data/dev-seed.db node dist/index.js serve`
(`scripts/seed-dev-db.js` builds a deep sample taxonomy; `data/*.db` is gitignored - never commit
real data).

## Category editor: add / delete categories (issue #101)

The pencil beside the sidebar's "Categories" heading (LEFT of the colors toggle) opens a modal
that adds and deletes categories by hand. Adding is unremarkable; the DELETE is the only feature
in the app that destroys posts, so treat everything below as load-bearing.

**The rule (the owner's decision on #101): deleting a category deletes ONLY the posts it orphans.**
`Database.planCategoryDeletion` is the single place that decides: the subtree's ids
(`getCategorySubtreeIds`, a recursive CTE) plus the bookmarks that have a link INTO the subtree and
none outside it. A post also filed under a surviving category is kept and merely unlinked.
`deleteCategory` runs that same plan inside ONE transaction, deletes each orphan through the
existing `deleteBookmark` (so it is tombstoned in `deleted_bookmarks` and a later sync cannot
re-add it), then deletes the subtree's ROOT row only - `categories.parent_id` and
`bookmark_categories.category_id` are `ON DELETE CASCADE`, so the descendants and every remaining
link go with it.

The **preview and the delete can never disagree**, because the preview route runs the same
`planCategoryDeletion`. That is the whole point of splitting it out: the confirmation dialog states
a number that posts are then deleted by, so a second, independently-written count would be a bug
waiting to happen. Server surface: `POST /api/categories` (409 on a sibling name already taken -
deliberately NOT `getOrCreateCategory`'s merge, which is what the taxonomy passes want and not what
an owner typing a new name is asking for), `GET /api/categories/:id/deletion` (read-only) and
`DELETE /api/categories/:id`. All three need nothing but `db`, so they are live on a
`buildServer(db)`; the two WRITES are refused 409 while a sync or a ranking run is going, since an
ingest is minting the very categories an edit would move under.

Frontend: `src/web/public/category-editor.js` (`XBOCategoryEditor`) is the pure, unit-tested half -
the name validation (case-insensitive among siblings, matching `findCategory`'s NOCASE collation),
the dialog's prose, and `needsConfirm`, which **fails closed**: "don't ask again" (guarded
localStorage) may silence a sub-category delete but NEVER a root, and an unknown node always
confirms. `app.js` owns the markup. The editor's tree is a nested `<ul>` DISCLOSURE list, not an ARIA
`tree` (each row carries real buttons, the opposite of a tree's single-focus contract). A
sub-category is added from the "+" INLINE after each category's name (`buildCatAddChildButton`),
which opens the name form as the FIRST child of that category; only the top level keeps a
standalone "Add a top-level category" row. At `maxDepth` the "+" stays in place but is
`aria-disabled` (focusable, tooltip kept) and states `XBOCategoryEditor.depthLimitMessage`, which
`POST /api/categories` also refuses with (400). The "+" shares a `white-space: nowrap` span with
the name's last word (`splitLastWord`) so it never wraps onto a line alone. A leaf's twisty is an
inert `.is-leaf` spacer. The bin is the LAST control of every row (after the person toggle); depth
is a spacer INSIDE the row (`--ced-depth`), so the trailing controls line up down the tree. A
twisty opens its group IN PLACE, never by re-rendering - a mid-drag hover-expand would otherwise
destroy the grip holding the pointer. The header (title + prose) sits above a divider and the
tree in its own inset `.cat-editor-workspace`; Done spans the panel. The modal is most of the viewport (full screen on a phone). After a delete the viewer drops every cached view and resets the card pool (posts
went, and the ones spared were re-filed), and a selection inside the deleted subtree falls back to
the empty state.

Escape inside any modal over the tree must not also collapse the sidebar: the sidebar's own
Escape handler bails on `isCatEditorOpen() || isCatDeleteOpen() || isMovePickerOpen()`, the same
way it already bailed for the settings popover and the setup dialog. Without it the drawer closed
underneath, went `inert`, and the pencil the editor hands focus back to could not take it.

## In-app Recategorize (top bar, between Sync and Settings)

Two options behind one flow: `redesign` ("Propose a new tree": pass 1's `redesign` TaxonomyMode -
the design prompt with the current tree as CONTEXT, not anchors, so it may restructure the owner's
categories too) and `extend` ("Keep the tree, only add": the sync's `incremental` pass over EVERY
stored bookmark). Core: `src/categorize/proposal.ts` (draft model, matching, diff, validation,
apply) + `src/categorize/recategorize.ts` (generate / accept / refile); web: `recategorize-job.ts`
(one `RecategorizeRunner` slot, `step` = proposal|accept|refile) and the `/api/recategorize*` routes;
client pure half `recategorize.js` (`XBORecategorize`). Load-bearing rules:

- **A proposal changes no data.** It is a DRAFT in `run_state` (`RECATEGORIZE_DRAFT_KEY`), edited
  by `PUT /api/recategorize/draft`, so it survives a reload; Cancel is `DELETE`. Both draft keys
  are reset-cleared library state.
- **"Only add" is enforced structurally**: `rebaseAdditions` rebuilds every extend draft (each save
  and each read) from the LIVE tree plus the client's source-less nodes, so a client cannot rename,
  move or drop an existing category, and a sync's new categories appear locked.
- **Origin rule** (`draftOrigin`): a node kept from an owner category (`sourceId`) stays `user`; a
  node the owner created or renamed in review (`edited`) becomes `user`; the rest `generated`.
  `replaceCategoryTree` KEEPS matched rows (id, links) - parking them under temp names so the
  UNIQUE constraints cannot trip - deletes the rest, and stores the editor's order as positions.
- **Atomicity**: the tree write, draft clear and `RECATEGORIZE_REFILE_KEY` (posts left to re-file)
  land in ONE transaction; then every post is re-filed from scratch (`refileBookmarks`: links
  REPLACED, strict resolver, `Uncategorized` fallback), each batch with its progress mark. A failed
  batch leaves the new tree, a "Re-filed X of N" error and `POST /api/recategorize/refile` (the
  strip's Try again) to finish.
- **Every step needs `{ confirm: true }`**: the chooser's option buttons (they state both passes'
  cost) for phase 1, the accept confirmation (per-post phase 2 pricing) for accept/refile.
- **Job lock**: a running recategorize refuses sync, rank (both), find, refresh from X, reset,
  rubric writes, every category write and manual post moves; it refuses to start while any of
  those runs.
- It reuses the sync's builders (`loadArticleContext`, the pass-1 designer, `BatchCategorizer`,
  `strictFilings`), so anything a sync's prompts gain, recategorize's gain too - image alt/OCR
  text included (`proposal.test.ts` pins it for both proposals and the re-file). The CLI
  `recategorize` (anchored redesign, keeps owner categories) is unchanged and shares those builders.
- The editor reuses the category editor's rows (`.ced-*`), the drag engine (`startRowDrag` +
  `hoverTreeDrop`, which take `roots`/`maxDepth`/`lookup`/`problemFor`/`expand` from the spec) and
  the move picker (`movePicker.roots`/`lookup`/`commit`), all on the draft, never the live tree.

## Find bookmarks for a category

The editor row's magnifier asks the configured phase-2 FILING METHOD which already-stored
bookmarks outside the category's subtree belong in it (`src/categorize/find.ts`, a `FindMatcher`:
`llmFindMatcher` is a narrow one-category prompt on the assignment-role model, not the full filing
prompt; `filingFindMatcher` walks each bookmark down the whole tree with Jev and matches a path at
or below the category) and ADDS links to that category only (`addBookmarksToCategory`; undo is
`removeBookmarksFromCategory`, which never strands a post). It runs as a `FindRunner` job
(`src/web/find-job.ts`; `JobRunner.start(job)` takes a per-run job) that shares the one progress
strip (`XBORanking.progressSource`'s third job) and holds sync, reset and category writes back
while it runs. A per-token method (a paid filing model, or Jev - always per token, described
without a call by `find-job.ts`'s `jevSpend`) makes `POST /api/categories/:id/find-bookmarks`
demand `{ confirm: true }`, re-checked at the POST; the preview GET is free. With Jev no language
model is touched at all.

## Manual move to another category (issues #92, #99)

The owner can re-file ONE post by hand, two ways into ONE action. **"Move" is re-file, not add**
(the owner's decision on #92): `Database.setBookmarkCategories` DELETEs every
`bookmark_categories` row for the bookmark and INSERTs the chosen ones in one transaction,
so a post that the assignment pass multi-labelled collapses to exactly the category picked.
`PUT /api/bookmarks/:id/category` `{ categoryId }` validates the TARGET (400 for an unknown or
malformed id - a bad request) separately from the BOOKMARK (404), and needs nothing but `db`, so
it is fully live on a `buildServer(db)` with no sync/rank wiring.

Because the write is replace-all, the ONLY thing that can put a multi-labelled post back is a
snapshot of its membership taken BEFORE it - which is what makes the move toast's **Undo** (issue
#99) work. `XBOMoveUndo` (`move-undo.js`, pure) takes that snapshot off the `categoryIds` every
listed bookmark already carries, decides whether Undo is worth offering (a post filed nowhere has
no prior state; a move that changed nothing has nothing to undo) and owns the toast's dwell time.
Undo is then the SAME re-file run backwards, not a second path: `refileBookmark` takes a LIST of
targets, the route's `{ categoryIds: [...] }` form is that list, and `applyMoveDelta` is symmetric,
so every rolled-up counter lands exactly where it started. `restoreCardToView` is the mirror of
`commitCardOut` (the card was hidden, never detached, so it is still pooled with its mounted
embeds) and only reinstates a card the open TAB still accepts. The toast's second action, **View**,
is `revealBookmark`: it falls back to the All tab when the open one excludes the post, drives
`loadMore` up to `REVEAL_MAX_PAGES` to reach it, then focuses the card and rings it
(`.bookmark-card.is-located`) - focus first, because a ring is the second channel, never the only
one.

The two surfaces are `app.js`'s `startCardDrag` (the card's `.card-grip`, LEFT of the read chip)
and `openMovePicker` (the `.move-btn`, between Favorite and Summarize); both end in
`moveBookmarkToCategory`, which is the only place the re-file's consequences are settled.

- **The drag is POINTER events, not HTML5 DnD** - the same idiom the category grips use. It works with a finger, it is unaffected by the cross-origin X embeds a card is full of,
  and hover-expand timing stays in `app.js`. Expanding a hovered category is delegated to the
  tree's OWN toggle, which is what makes drilling in recursive for free. The grip also OPENS THE
  PICKER on a press that never became a drag (and on Enter/Space): a focusable control that only
  answers to a pointer gesture would be a dead stop for the keyboard. **Which of the two gestures
  happened is the pure `card-drag.js`** (`XBOCardDrag.passedSlop` / `gestureOutcome`), and the
  drawer is opened in `begin()` - once the press HAS become a drag and needs the tree as a drop
  target - never at `pointerdown`. Opening it up front was issue #100's bug: on a phone a tap on
  the grip opened the picker AND the sidebar behind it.
- **The picker is the accessible equivalent** and a real ARIA `tree`, so it owns that contract in
  full (arrow keys walk the VISIBLE rows, Right opens then steps in, Left closes then climbs out,
  Home/End, Enter/Space select). Its pure half is `src/web/public/category-picker.js`
  (`XBOCategoryPicker`: the search filter - the sidebar's, so it prunes identically -
  `visibleItems`, `focusTarget`/`lateralTarget`, `isNoOp`, `pathLabel`), unit-tested DOM-free like
  `tree-counts.js`. It carries no grips; the same modal doubles as a category's "Move to…".
- **Counts are `XBOTreeCounts.applyMoveDelta`**: the source chains lose the post and the
  destination chain gains it, as two sequenced `applyCountDelta` calls, so an ancestor common to
  both nets ZERO - correct, because a rolled-up count is DISTINCT bookmarks in the subtree.
- **Caches are decided per SUBTREE, not per direct category** (`syncCachedViewsOnMove`): a cached
  view can be an ancestor showing a rolled-up list. A subtree the post LEFT has it spliced out of
  its id lists; a subtree it JOINED has its id lists dropped (where the server's sort would place
  it is not knowable client-side); a subtree that held it before and still does is untouched. The
  pooled CARD is never released - the post still exists, and detaching it would reload its X
  embeds (#67, #89).
- **The exit animation is only the settling half of #95's** (`reflowCardOut`): the posts below FLIP
  up to close the gap, with no slide-right and no fade - a re-file is not a dismissal. It shares
  `commitCardOut` with `dropCardFromView`, so the two exits differ only in motion.
- **Focus cannot always go back to the trigger.** A moved post's card is hidden, and focusing a
  control inside a hidden subtree is a silent no-op that strands focus on `<body>`; the picker
  falls back to the DESTINATION's sidebar button (`returnFocusFromPicker`).

## Article extraction (issue #4, reader removed in the "summarize-ux" change)

`src/articles/extract-link.ts` finds the primary link in a bookmark's stored post text (all
links are t.co-shortened by X, so this cannot tell an article from a link back to a post
until it is fetched); `src/articles/fetch-article.ts` fetches it server-side (timeout,
`NON_ARTICLE_HOSTS` short-circuits an x.com/twitter.com link, redirects followed so
t.co/shorteners resolve to the real destination before extraction) and extracts it with
`@mozilla/readability` over a `linkedom` DOM, sanitizing the result with `sanitize-html`
before it is ever cached or served - never trust fetched HTML. Results (success or
failure) are cached in the `articles` table (`src/db/schema.ts`, keyed by `bookmark_id`)
via `Database.getArticleForBookmark` / `saveArticle`, so a bookmark's link is fetched at
most once. There is no longer a standalone in-app "Read article" reader or an
`/api/bookmarks/:id/article` route - it was removed as redundant with the card X's own
embed already renders for an external link. This extraction/cache still exists solely to
feed Summarize (`getOrFetchArticle` in `src/web/server.ts`, called only from the summary
endpoint) and, via a separate URL-keyed cache, categorization (issue #25 below).
A cached `failed` row is served forever; `refetch-articles` (`src/articles/refetch.ts`) is the
explicit retry, and it drops only a recovered bookmark's (body-less) summary. When Readability
rejects a page, `extractArticle` falls back to `extractProseFallback`: the page's own paragraphs
rebuilt as escaped plain text, gated on real prose (`MIN_FALLBACK_PROSE_*`) so an app shell, video
or landing page still yields no body - real SPA pages (prose in a crawler copy under a loading
placeholder) are why it exists.
`ServerOptions.articleFetcher` is the injection seam for offline tests (mirrors the
`XClient`/`BatchCategorizer` pattern) - never let a test hit the real network.
`scripts/copy-assets.js` copies `public/` recursively (`fs.cpSync`), which is what lets
`src/web/public/fixtures/sample-article.html` (a fixture article page with nav/ads/scripts
Readability must strip) ship as a servable asset; both the article tests and the dev seed
(`scripts/seed-dev-db.js`'s "Reader View Demo" category, whose name predates the removal)
point at it so extraction is exercised fully offline, end to end, with zero real network
calls. `HttpArticleFetcher`'s `USER_AGENT` is a realistic desktop browser string, not a
self-identifying one - some sites' basic anti-scraping checks 404/403 an honest bot UA even
though the page resolves fine for a real browser (issue #28); its tests spin up a real local
`http` server (not just a mocked `fetch`) to exercise actual redirect-following and this UA
behavior end to end.

## On-demand bookmark summaries (issue #5)

Clicking "Summarize" (or "Summary", once one is saved) on a card opens a large in-app modal
with an on-demand LLM summary of the bookmark: the post text, plus its extracted article
content (reusing the fetch/cache above) when the link is an article. Generated via
`LlmSummaryGenerator` (`src/summarize/summarizer.ts`), which runs on the `summary` role's
runner from the same provider factory as categorization (Claude Sonnet 5.5 by default, chosen
for summary quality over the Haiku-class assignment model - the `summary` `suggestedFor` in
`src/llm/providers/anthropic-catalog.ts`, overridable via `XBOOKMARKS_SUMMARY_MODEL`) - never the
paid API. Cached in the `summaries` table (`src/db/schema.ts`, keyed by
`bookmark_id`) via `Database.getSummaryForBookmark` / `saveSummary`, so a bookmark is
summarized at most once. Server surface: `POST /api/bookmarks/:id/summary` (cache-or-generate;
POST because a miss has side effects, see "Local-trust hardening")
and `GET /api/summary-status` (`{ available, reason? }`, used by the client to disable/tooltip
the button up front - `reason` is the provider's own message). `ServerOptions.summaryGenerator`
(plus `summaryUnavailableReason`) is the injection seam for offline tests.

The bookmark list endpoint (`toViewerBookmarks` in `src/web/server.ts`) exposes `hasSummary`
(a cheap `Database.getSummarizedBookmarkIds` existence check, never the summary text) so the
action-row control can render "Summary" (a saved one exists, always openable from cache - no
provider needed) vs "Summarize" (generates on demand, needs the provider); `app.js`'s
`applySummarizeButtonLabel`/`markSummarized` flip a card's button in place after a fresh
generation, without a full reload. `node dist/index.js clear-summaries`
(`Database.clearSummaries`, wired in `src/index.ts`) deletes every cached summary - the fix
for a bad-summary bug (e.g. a cached refusal string) is to wipe and regenerate, never a
migration; it is explicit-only and idempotent.

A summary is only ever built from content that is already IN the prompt: the post's own prose
(`postProse` strips the opaque `t.co` URLs X leaves in the text), the reader-view article body,
or - when the body could not be read - the ingest-time link-metadata cache's OG title/description
(a pure cache read; the endpoint never fetches for this). When `hasSummarizableContent` finds none
of those, the endpoint answers **422 with `NOTHING_TO_SUMMARIZE_MESSAGE` without calling the
model**, and the client renders it as a calm explanatory state with no Retry. This is load-bearing:
the `claude-cli` adapter is hardened with `--tools ""` (no web fetch, by design - see above), so a
prompt whose only subject is a URL is unanswerable and the model replies "I can't access external
URLs... paste the post text" - which was then cached as if it were the summary. Never "fix" that by
re-enabling the CLI's tools; put the content in the prompt or say there is none.

Unlike ingestion/categorization, the web viewer needs no secrets to browse. `cmdServe`
(`src/index.ts`) wires a real `LlmSummaryGenerator` only when the summary role's provider reports
`check() === 'ok'`, leaving it `undefined` otherwise. Then `POST /api/bookmarks/:id/summary` returns 503
with the provider's actionable message instead of crashing or hanging, and the client disables the
button with that message as its tooltip; a *failed call* on an available provider returns 502 with
the adapter's message and the button stays enabled so a retry is possible. Browsing and
already-cached summaries never require any provider at all.

The stored summary is Markdown, not plain prose: `buildSummaryPrompt` asks the model for a
short lead, a tight bullet list and/or short paragraphs, and **bold** on key terms (structure
only where it aids clarity - a one-line post still gets one plain sentence). The viewer never
inserts model output as raw HTML - `src/web/public/render-markdown.js` (`renderSummaryMarkdown`)
parses the Markdown with `marked` and sanitizes the result with `DOMPurify` against a tight
tag/attribute allowlist (`p, strong, em, ul/ol/li, code, pre, a, br, h3/h4`; `href` only,
http(s)-only `ALLOWED_URI_REGEXP`) before `app.js`'s `renderSummaryResult` sets it as
`innerHTML` - this is the one deliberate `innerHTML` write in the viewer, and it must stay
paired with that sanitize step; the summary is model output derived from untrusted
bookmark/article content, so treat it as hostile input, never trusted markup. `marked`/
`dompurify` are vendored as plain `<script>` globals under `src/web/public/vendor/` (copied
into `dist/` by `copy-assets.js` like every other public asset) rather than loaded from a CDN,
matching how the rest of the viewer ships; re-vendor by copying `node_modules/marked/lib/marked.umd.js`
and `node_modules/dompurify/dist/purify.min.js` (minus the `sourceMappingURL` line) on EVERY bump of
either package - `npm audit` cannot see these copies, so `vendor.test.ts` fails until they match
the installed builds. `render-markdown.test.ts` exercises the same
module in Node via `jsdom` (added as a devDependency solely for this - `DOMPurify` needs a real
DOM and silently no-ops against `linkedom`, unlike the rest of this codebase's browser-JS tests
which avoid a DOM dependency entirely) plus real `marked`/`dompurify`, injected as its offline
test seam; this is the one browser module in `src/web/public/` that needs jsdom; keep new ones
DOM-free where possible instead of extending this pattern. A pre-existing plain-text summary
(saved before this change) still renders correctly - Markdown with no syntax is just a
paragraph - so no migration or backfill is needed; `clear-summaries` (above) is only for an
owner who wants the *formatted* style on existing summaries.

**Environment gotcha, not caused by this change:** a bare `npm install` in this worktree can
leave `vitest`'s `rolldown` dependency without its platform native binding (`Cannot find native
binding` from `@rolldown/binding-<platform>`) - this is the long-standing npm optional-deps bug
(npm/cli#4828), reproducible even on an unmodified checkout. Fix with
`npm install --no-save @rolldown/binding-<platform>@<rolldown's exact version>` (e.g.
`darwin-arm64`) rather than reinstalling `node_modules` again, which reproduces it. The same bug
bites a dependency BUMP: `npm install <pkg>@<v>` (even `--package-lock-only`) deletes every other
platform's `@rolldown/binding-*` entry from `package-lock.json`, which breaks `npm ci` on CI. Check
`git diff --stat package-lock.json`; if it removed those, restore the lockfile and update only the
bumped packages' entries (version/resolved/integrity), then confirm with `npm ci`.

## Article title as a categorization signal (issue #25)

A link-heavy bookmark (little text besides a URL) otherwise gives the categorizer almost nothing
to go on and falls back to `Uncategorized`. `src/articles/link-metadata.ts`'s `buildArticleContext`
fixes this: for each bookmark whose text contains a link (`extractArticleLink`), it fetches the
linked article's title/excerpt by reusing the same `ArticleFetcher` interface as the #4 reader view
(`src/articles/fetch-article.ts`), then feeds a `Map<postId, ArticleContext>` into BOTH
`taxonomy.ts`'s pass-1 prompts and `prompt.ts`'s `buildPrompt` (an
optional trailing arg on each, and on `TaxonomyDesigner.designTaxonomy` /
`BatchCategorizer.categorizeBatch`). Cached in a dedicated `article_link_metadata` table
(`src/db/schema.ts`), keyed by **URL, not bookmark id** - unlike the #4 `articles` cache, this must
be populated during `runIngest`/`recategorizeAll` categorization, before a new bookmark has a
bookmark id, and URL-keying also dedups bookmarks that share a link. A failure or thrown error is
cached too (mirrors `articles`), so a dead link is not retried every run, and a bounded number of
distinct URLs are fetched concurrently (`buildArticleContext`'s `concurrency` param) so a large
batch never fetches serially. `IngestDeps.articleFetcher` / `RecategorizeDeps.articleFetcher` is the
injection seam for offline tests (defaults to a real `HttpArticleFetcher`, mirroring
`ServerOptions.articleFetcher`) - a fetch failure/timeout silently degrades to the pre-#25 signal
(post text + domain only) and never blocks ingest. Because `recategorizeAll` re-runs both passes
over every stored bookmark, it is also how the owner reaches this benefit for bookmarks already
sitting in `Uncategorized` from before this feature existed.

## Preview cards vs. readable articles (issues #26, #45, #46)

A **preview card** and a **readable article** were originally two independent capabilities.
A card needs only OpenGraph/`twitter:*` metadata, which most pages have (tools, repos,
videos, product pages); a readable body is rarer. So `article_link_metadata.status` stays
TRI-state - `ok` (readable body, and enough metadata for a card), `card` (metadata only, no
body) or `failed` (nothing usable). But the viewer no longer renders its own preview card
below the embed (issue #46): the embedded tweet already shows X's own card for an external
link, so a second card under it was always a visible duplicate. The in-app "Read article"
reader that `status === 'ok'` used to gate was itself later removed (see the article
extraction section above) as an equally redundant duplicate of that same embed card.
`resolveArticleLinkMetadata` (`src/articles/link-metadata.ts`) is still the
single place that decides which of the three a fetch produced; a `card` row is still real
content for the parts that consume it - it feeds the categorization context (issue #25) and
the summary prompt (issue #5) exactly like an `ok` row does. Only the viewer's rendered card
was removed - the fetch, the cache, and every non-card consumer of it are untouched.

**`t.co` does not HTTP-redirect for a browser User-Agent.** It answers the realistic UA
issue #28 introduced with HTTP 200 and a tiny `<meta refresh>` + `location.replace(...)`
bounce page (a bot UA still gets a 301), so `fetch`'s `redirect: 'follow'` never reaches
the destination and EVERY link in the library died at that interstitial. `HttpArticleFetcher`
therefore follows HTML interstitials itself (`extractInterstitialRedirect`, bounded hops,
only on a page with no visible text) and reports the `resolvedUrl` it landed on - which is
what the card's domain and "open the original" must use, never the `t.co` URL. Validate
any change to this against REAL links, not fixtures: fixtures cannot reproduce it.

"Confirmed" (a readable article body, as opposed to a card-only or failed link) means
`article_link_metadata.status === 'ok'` (the same URL-keyed cache issue #25 introduced): `src/articles/fetch-article.ts`'s
`extractArticle` scrapes the card (`extractLinkPreview`, OpenGraph -> `twitter:*` ->
`<meta name=description>`/`<title>`) from the same parsed document used for Readability,
onto a `preview: LinkPreviewData | null` carried by BOTH result variants (sanitized:
whitespace-collapsed, length-capped, image resolved to an absolute http(s) URL or dropped);
a card with no title is null, since a domain-only box beats nothing by less than the plain
link does. `link-metadata.ts`'s `resolveArticleLinkMetadata` prefers those fields over the
plain `title`/`excerpt`/`siteName` ones, and a card on a FAILED body extraction is exactly
the `card` outcome. The cache table gained `image`/`site_name`/`resolved_url`
columns (`ArticleLinkMetadata` in `src/types.ts`); `Database`'s constructor runs a
`PRAGMA table_info`-guarded migration (`ARTICLE_LINK_METADATA_ADDED_COLUMNS` in
`src/db/schema.ts`) so an existing on-disk DB gains the columns without losing data.

Critically, the bookmark list endpoint (`toViewerBookmarks` in `src/web/server.ts`) only
ever READS this cache - it never fetches live. The cache is populated once, at ingest time,
by issue #25's `buildArticleContext` (run over every bookmark on `run`/`recategorize`), so
by the time a bookmark reaches the viewer its link has normally already been resolved; this
keeps the list endpoint a fast, offline-testable pure cache read with no network dependency
of its own (and is why `ServerOptions.articleFetcher` is untouched by this feature - it still
only backs the on-demand `/summary` endpoint). A bookmark whose link predates issue #25, or
hasn't been through `recategorize` yet, gains nothing extra for Summarize/categorization
until it has - see issue #39 below for the lightweight way to backfill this without a full
`recategorize`. `resolveManyArticleLinkMetadata`
(concurrency-bounded, dedup'd by URL) is the shared worker-pool ingest uses; the server does
not call it, since it never fetches.

Frontend: the bookmark card renders only the tweet embed and the top action row - no
separate preview card beneath it (removed in issue #46, along with `hasPreview`/`preview`
from the `/api/categories/:id/bookmarks` response; see `toViewerBookmarks` in `server.ts`),
and no "Read article" button either (removed later, along with `hasArticle`/`articleUrl` -
see the article extraction section above).

## Metadata backfill for a pre-existing library (issue #39)

`node dist/index.js backfill-previews` (`src/articles/backfill.ts`'s `backfillArticlePreviews`,
wired in `src/index.ts` next to `run`/`recategorize`) fetches + caches `article_link_metadata` for
already-stored bookmarks whose link has no cached row (or is cached `failed`, with `--retry-failed`)
- for a library synced before issues #25/#26 existed, so Summarize/categorization only need this,
never a full `recategorize` (which would also re-run the Opus taxonomy pass and reshuffle the
tree). It touches ONLY the URL-keyed metadata cache - no bookmark, category, or taxonomy row is
read or written - and reuses `resolveManyArticleLinkMetadata`/`resolveArticleLinkMetadata`
(`src/articles/link-metadata.ts`) exactly as ingest and the viewer do, via a cache view that reports
the selected urls as uncached so the real fetch-or-cache path runs unmodified; it is not a second
fetcher. Idempotent and resumable: a url already cached `ok` (or `failed` without `--retry-failed`)
is skipped, so re-running only touches what's still missing. A normal `run` already backfills new
bookmarks as it ingests them (via `buildArticleContext`), so this command is only needed once per
backlog, or again after `--retry-failed` if links were down and are now reachable.

## X-native Articles (`x.com/i/article/<id>`)

X's embed renders its own long-form Articles as a bare link, and their link is a t.co hop back to
x.com that no fetch can read. The data comes from the X API instead: the bookmarks request asks
for the post `article` field (+ `article.cover_media`, `referenced_tweets.id` for quoted Articles),
parsed **tolerantly** in `src/x/article.ts` (the v2 spec types `article` as a bare object, so the
sub-field names are best-effort; an unreadable shape warns and never drops the bookmark, the first
raw shape is logged once, and a 400 on the new fields falls back to the legacy field set). Stored in
`x_articles`, keyed by the Article's HOST post id; a quote joins via `bookmarks.quoted_post_id`
(`Database.getXArticlesForBookmarks`). It feeds: the viewer's "X Article" card (`xArticle` in the
list response, `renderXArticleCard` in `app.js` - independent of the removed #46 preview card),
categorization context (`buildArticleContext` uses title/preview and skips the link fetch), and
Summarize (`plain_text` as the article body). `backfill-x-articles` (`src/x/backfill-articles.ts`)
reads it for already-stored bookmarks via `GET /2/tweets?ids=` - PAID reads, so it selects only
bookmarks whose cached `resolved_url` is an X Article or X post, supports `--dry-run`, and only
authenticates when there is something to read.

## Images: media from X, local OCR, the in-place refresh (`src/images/`, `src/x/refresh.ts`)

The bookmarks request also asks for `attachments.media_keys` + `referenced_tweets.id.attachments.media_keys`
with `media.fields` (`src/x/article.ts`). `src/x/client.ts`'s `FIELD_TIERS` steps down on a 400: first
without the quoted posts' media, then the legacy set - so a refused expansion costs that data, never the
sync. `RawBookmark.media`/`quotedMedia` UNDEFINED means "not asked" and must never erase stored rows
(`writeMediaData`); `[]` means "no media now". Rows live in `post_media`, keyed by the post that CARRIES
them (the bookmark's `post_id` or its `quoted_post_id`, like `x_articles`), so a sync writes them BEFORE
the bookmark is stored and reads the new photos' text (time-boxed, `SYNC_IMAGE_TEXT_BUDGET_MS`) before
pass 1 - image text reaches every prompt through `ArticleContext.imageText` (`formatImageText`, bounded,
labelled per image). An unchanged image URL keeps its OCR text; a changed one resets to `pending`.

OCR is LOCAL and free: macOS Vision through `osascript` + AppleScriptObjC (`VISION_SCRIPT`, passed inline
with `-e`, no compiled helper), else `tesseract` on the PATH, else `unavailable` (retried once an engine
exists). Photos only; `failed` retries up to `OCR_MAX_ATTEMPTS`. Images are downloaded by
`HttpImageFetcher` - host policy on every hop plus an allowlist of X's media hosts (`X_MEDIA_HOSTS`),
size-capped. `ImageTextWorker` is deliberately NOT a `JobRunner`: OCR must never hold the sync slot; it
runs one background pass at a time (`kick`), and `/api/setup` / `/api/refresh` report its progress.
Tests inject a stub recognizer/fetcher; one real-OCR test on `src/images/fixtures/synthetic-text.png`
runs only when a recognizer exists.

"Refresh from X" (Sync panel, `POST /api/refresh { scope: 'newest' | 'all', confirm: true }`) re-pages
the owner's bookmarks timeline (owned reads) and calls `Database.refreshBookmarkFromX`, which updates only
X-sourced columns + Article/quote/media data and returns `deleted` for a tombstoned post and
`not-stored` for a new one - it must never touch categories, origin, lists, scores, summaries, read or
favorite state (`refresh.test.ts` snapshots all of them). Prices and their source/date are ONE place,
`src/x/pricing.ts`; estimates round their top up (`formatCostRange` / `XBORefresh.costText`). It holds
its own job slot and is mutually exclusive with sync, rank, find and reset. Its strip stays "running"
while the OCR it kicked is still reading (`XBORefresh.stripStatus`).

## Jev ranking pass (`XBOOKMARKS_RANKER`, issue #62)

A PAID pass that scores each stored bookmark for learning value with TypeSafe/Jev `Score`
questions over `BookmarkContent` (below) - the consumer that structure was built for. Additive end
to end: nothing in ingestion, categorization, summaries or browsing reads it, and with it off the
library and the viewer are byte-identical to before.

**It is ON by default (`typesafe`) and gated by the KEY, not by an env opt-in.** `DEFAULT_RANKER`
is `typesafe`, an unrecognized `XBOOKMARKS_RANKER` keeps that default, and only an explicit
`XBOOKMARKS_RANKER=off` disables the feature. What decides whether a run is POSSIBLE is whether
`TYPESAFE_API_KEY` resolves: without it `rank` refuses and the in-app control is disabled, showing
`TYPESAFE_API_KEY_MISSING` (`src/config.ts`) as the blocker's leading sentence - which is why that
constant leads the thrown message. **No-silent-spend is unchanged, and is now carried entirely by
the gates that follow, never by the default:** `rank` only runs when invoked, `reportRankerBilling`
announces the per-token price on every run, and the in-app run additionally requires the explicit
paid confirmation below. A resolvable key makes the button offerable and nothing more.

`src/rank/` is split the way `src/categorize/typesafe/` is, and for the same reason: `rubric.ts` is
PURE (the questions, their levels, the weights, and the weighted combination - no SDK, no DB, no
clock) and `state.ts` is pure too (`BookmarkContent` -> Jev JSON state, with per-part caps);
`client.ts` is the only file that touches the SDK, and it REUSES the categorizer's
`describeTypeSafeError`/`DEFAULT_TYPESAFE_MODEL` rather than restating how a TypeSafe failure is
redacted. `ranker.ts` orchestrates (concurrency, resume, the summary), `build.ts` is the single
gate. Whole rubric = ONE `systemOne` call per bookmark: TypeSafe answers questions in parallel
against one shared state, which is what makes a decomposed rubric affordable.

Paid safety: `requireRankerCredentials` still checks the `off` switch before the key (so an owner
who disabled ranking is told that, not that their key is missing), but with the default on, the
real gate is the key. A `TYPESAFE_API_KEY` left over from a categorization experiment cannot spend
anything by itself - it only makes `rank` runnable and the button pressable, and both still
announce and/or confirm before a call. `rank --dry-run` reports the size of a run while making no
call.

Storage is `bookmark_scores` (`src/db/schema.ts`), keyed by bookmark AND `rubric_version` since
issue #102: normalized 0..1 `score`, the model's own `confidence`, the per-dimension breakdown as
JSON (read tolerantly - a blob this build cannot parse degrades to no dimensions, never to an
exception), and `rubric_version`. That version is load-bearing: `getBookmarksToScore` re-selects a
bookmark with no row under THIS rubric, which is what stops two scales being sorted against each
other, and it is why `buildRubric` hashes `XBOOKMARKS_RANKER_INTERESTS` into the tag. **Every
consumer that shows or sorts scores must scope its read to the ACTIVE preset's version** - the
`rubricVersion` argument on `getBookmarkScore(s)`, `countScoredBookmarks`, `clearBookmarkScores`
and `getBookmarksForCategory`; omitting it means "any rubric at all", which is only right for a
caller with no notion of an active preset. **An absent row means "never ranked", never "scored
zero"** - every consumer must honor that, which is why `sort=score` puts unranked bookmarks LAST -
in BOTH directions, since #97 (`sc.score IS NULL` is sorted ascending whichever way the score
itself runs; flipping it would claim the model judged an unjudged post worst of all) - and the
viewer renders the hollow "not ranked" badge (issue #98) rather than a zero.

Surface: `score` on every listed bookmark (a pure cache read in `toViewerBookmarks`, empty when
ranking was never run), `?sort=score` on `/api/categories/:id/bookmarks` (server-side, because
paging is), a `ranking` block on `/api/setup` (`scored`/`total`, plus what the in-app trigger needs
- see issue #80 below), and in the viewer the floating sort selector (#97, below) plus a
`.score-chip` on each ranked card.
`src/web/public/sort-order.js` (`XBOSortOrder`) is the pure, unit-tested half (guarded persistence,
the query params, the direction's per-field wording, the rating/breakdown formatting) in the same
style as `post-scale.js`. Changing the ordering DROPS every cached view (`viewCaches`) wholesale -
they were paged under the old one - the same way a completed sync does.

The chip **draws** the rubric breakdown rather than stating it in a native `title`: one shared
`#score-detail` popover (a meter per question, `renderScoreDetail`/`positionScoreDetail` in
`app.js`), fed by the pure `XBOSortOrder.scoreBreakdown`. Four things are load-bearing. The popover
is mounted on `<body>`, never inside a card - `.bookmark-card` carries both `contain: layout` and
the post-size `zoom`, either of which would trap and rescale it - and is positioned in JS from the
chip's own rect, flipping above and clamping into the gutters. The chip is a real `<button>`
because hover is neither a keyboard nor a touch gesture; it opens on mouse `pointerenter` (guarded
on `pointerType`, or a tap would open and instantly re-toggle shut), on `:focus-visible` (plain
focus would fight the click's own toggle) and on click. Its `aria-label` still carries the WHOLE
verdict in prose and the popover is `aria-hidden`, so the graph is a drawing of what a screen
reader already heard - not a second, differently-worded source of the same numbers. And bar LENGTH
is the only magnitude channel: every bar wears one accent hue, because shading by value too would
encode the same number twice. `patchScoreChip` now has focus to carry across the swap (issue #91's
in-place chip replacement), so it closes an open popover and re-focuses the replacement.

`scripts/seed-dev-db.js` writes deterministic fake `bookmark_scores` rows (two thirds of the seed;
the rest deliberately unranked) so the chip, its graph and the Top score order can be exercised
with no paid Jev run.

Tests are entirely offline and must stay that way: `client.test.ts` drives the REAL SDK through its
injectable `Fetch`, `integration.test.ts` runs the REAL ranker against a local `http` server
standing in for the API and then asserts the viewer API's ordering. Never let a test reach
`api.typesafe.ai`, and never make a real Jev call to validate a change here.

## The floating sort selector (issue #97)

Sort is ONE control, and it is not in Settings. The old "Order" segmented control was removed from
the settings popover (the owner's call): an ordering control belongs beside what it orders, not
among post-size and theme switches. What replaced it is `#sort-bar`, a `position: sticky` pill that
is the FIRST child of `.content-inner` - so it starts in flow under the pane's top padding, clear
of the first post, and pins itself a hair below the tab bar once the list scrolls past it. The pill
is the only opaque part, so the posts visibly travel UNDER it; `#sort-sentinel` (zero height) is
what an IntersectionObserver watches to add `.is-stuck` (the elevation) rather than a scroll
listener, and its root margin is READ from the bar's own `top` instead of being restated in JS.
Being inside `.content-inner` is load-bearing: that block's width is fixed at `--content-measure`,
so the selector cannot change a card's box and cannot re-lay-out the X embeds (the #86 constraint).

It carries two dimensions, both persisted through `XBOSortOrder`'s guarded storage and both applied
SERVER-side because paging is: the FIELD (`sort=recent|score`, a native radiogroup - arrow keys and
type-ahead for free) and the DIRECTION (`dir=asc|desc`, one toggle button). The direction is named
in the FIELD's own words - "Newest first"/"Oldest first", "Highest first"/"Lowest first" - because
"descending" means neither; `directionToggleLabel` opens the accessible name with that visible
label so it still contains it (WCAG 2.5.3). Direction applies to the field ONLY: unranked bookmarks
stay last under Top score either way (see the ranking section above).

**Top score is disabled until something is ranked** (`/api/setup` `ranking.scored === 0`), because
ordering by a score nothing has is a control that silently does nothing. `scoreOrderAvailable`
fails CLOSED like `ranking.js`, and `resolveSortOrder` sends a stored "score" back to recency while
it is blocked - the stored CHOICE is untouched, so it returns by itself after the first run.
A disabled radio cannot take focus, so the explanation is not a tooltip alone: `.sort-note` renders
it as visible text AND is the radiogroup's `aria-describedby`, with a `title` for the pointer.
`applySetupState` re-runs this on every `/api/setup` read, which is how a finished rank run and a
reset both keep it in sync with no extra wiring.

**Scroll-to-top** (issue #99) is `#scroll-top`, one round button `position: fixed` to the
VIEWPORT's bottom-right corner at `--z-scroll-top` (below `--z-backdrop`, so the drawer's scrim
dims it with the content it scrolls). It moved there in #104 from a sticky anchor row at the top of
the pane; the anchor and the `<=560px` `.sort-bar { padding-right }` that reserved room for it are
both GONE, so the pill is centred at every width. `position: fixed` is what preserves the #86
constraint now: the button stays inside `.content` in the markup, so the keyboard reaches it before
the whole post list, but takes no part in that pane's flow and so can never change the box
`.content-inner` gives the cards. When it shows is the pure `XBOScrollTop.nextVisible`, which
carries TWO thresholds (`SHOW_AT`/`HIDE_AT`): one boundary makes the button flicker on and off
while the list is nudged around it. Below 640px `.toast-container` lifts its `bottom` clear of the
button, because a toast that wide would otherwise run under it.

**Changing the sort is a CONTENT-only refresh** - that was the visible glitch. `repageForSort`
calls `fetchAndRenderFirstPage({ sameCategory: true })`: the `sameCategory` flag keeps the posts on
screen (dimmed) instead of blanking them AND, the actual fix, skips `clearTabCounts()`, so the
filter tabs' badges are never emptied and repainted. `renderCountLine` additionally guards every
write on the value changing - a category's counts do not depend on its ordering, so re-paging must
not touch the tab bar's DOM at all (measured: zero mutations under a `MutationObserver` on
`#toolbar`, badges identical across 90 frames). The card POOL is kept, so re-paging only
re-sequences cards that are already mounted and no X embed reloads. The persisted page snapshot is
keyed by `sortKey(field, direction)`, not the field alone - a snapshot that survived a direction
flip would hydrate the list backwards.

## In-app ranking run (issue #80)

A ranking run is startable from the app, not only the CLI - the web-app-first rule applies to the
paid pass too. What is NOT relaxed is the cost invariant. The old rule here read "never add an
in-app button that starts a ranking run"; the reason behind it was that a paid run must never be
one careless click away, NOT that in-app ranking is forbidden. **The contract is now: an in-app
trigger is allowed, and it carries every gate the CLI has plus one the CLI does not need.** Four
gates, and all four are load-bearing:

1. **The key** - `requireRankerCredentials`, exactly as `rank` does (it checks the `off` switch
   first, then the key). The server-side wiring (`src/web/rank-job.ts`'s `createRankWiring`) is the
   only place that decides, and the SAME check is surfaced up front as `blocker` so the control
   explains itself instead of failing on press. Never re-derive this rule in the route or the
   client. The client splits that blocker with `XBORanking.blockerHeadline`/`blockerDetail`: the
   CAUSE is stated next to the disabled button, the credential chain's list of places a secret can
   live waits behind a disclosure.
2. **An explicit paid confirmation.** `POST /api/rank` refuses without `{ confirm: true }` (400),
   and the viewer sends it from ONE place: a confirm dialog that names the price before the scope
   and whose primary button restates the count. This is the in-app equivalent of deliberately
   typing `rank`, and it is why the button may exist at all. The blocker is RE-checked at the
   moment of the authorization, so a stale browser cannot spend money.
3. **Billing surfaced, every run.** `reportRankerBilling` writes into the run's progress stream, so
   the price tag is the first line the owner sees while it runs - never a silent spend.
4. **One run at a time**, and never racing a sync (either order) or a reset: two runs would pay
   twice, and an ingest is writing the very bookmarks a run selects.

The run is **incremental by default and must stay that way**: it takes the ranker's normal
selection (`getBookmarksToScore`, which skips anything already scored under the current rubric) and
must NEVER pass `rescoreAll`. Pressing it again after a later sync therefore pays only for the
newly-synced bookmarks, exactly as sync itself only fetches what is new; a run over zero unranked
bookmarks no-ops with a "nothing to rank" line rather than erroring. `pending` (a free
`planRanking` read - no API call) is what the panel and the dialog use to say how many a run would
score.

Mechanically it is the SYNC pattern, not a second one: `JobRunner` (`src/web/job-runner.ts`) is the
one-at-a-time-job-with-pollable-progress engine that `SyncRunner` and `RankRunner`
(`src/web/rank.ts`) both bind, `POST /api/rank` returns 202 and `GET /api/rank` is polled, and the
client paints the same `.sync-progress` strip through the shared `renderProgressStrip`. A completed
run drops the cached views the way a sort change does, so new chips and the score order appear with
no reload. A viewer built without the wiring degrades with 503, keeping `buildServer(db)` usable in
tests. Frontend rules live in `src/web/public/ranking.js` (`XBORanking`, pure + unit-tested), which
fails CLOSED: no state means no button.

The ranker's knobs stay OUT of the settings panel on purpose: what turns a run into a bill is the
confirmation, and burying a paid feature's switch among post-size and sort preferences would invite
exactly the careless click gate 2 exists to stop. The control lives in its OWN top-bar popover
(`#rank-toggle` / `#rank-panel`, an up/down-arrows icon immediately LEFT of the sync icon), not in
the sync panel - ranking is not part of syncing. The icon itself carries the running state
(`.rank-toggle.is-ranking`) and the backlog dot (below), since both outlive the popover being open.
Tests are offline end to end (`rank-job.test.ts`, `rank-api.test.ts`, `ranking.test.ts`,
`ranking-view.test.ts`); never let one reach `api.typesafe.ai`, and never make a real Jev call to
validate a change here.

## Ranking UX: one strip, the unranked dot, the per-post badge (issue #98)

**There is ONE progress strip and both jobs write to it.** A ranking run used to paint into its own
strip inside the rank popover, where it was invisible the moment the panel was dismissed and in a
different place from the sync the owner had watched a minute earlier. Both are one-at-a-time server
jobs whose progress is their own log, and the server refuses to run them at once, so they now share
`#sync-progress` under the filter tabs. `app.js` holds the two statuses (`syncStatusView` /
`rankStatusView` - held there, not read off `setupState`, because several are OPTIMISTIC: a
"Starting sync…" exists before any server confirmed anything) and the pure
`XBORanking.progressSource` picks between them: a RUNNING job wins, otherwise the most recently
started one. `progressOwner` is what the strip's Try again (which for a rank REOPENS the paid
dialog - a retry is a second authorization, never a repeat of the first) and its Dismiss dispatch
on. Do not give a new job its own strip; give it a `progressSource` case.

**The icon's blue dot is derived, never stored** (`#rank-dot`, `XBORanking.hasUnranked`): it is on
whenever `/api/setup` `ranking.scored < ranking.total` and the viewer HAS the ranking wiring, and
the panel's coverage line names the same number ("N of M bookmarks unranked"). It is deliberately
NOT `pending`, which also selects bookmarks scored under an older rubric - those have a verdict on
screen, so they are not "unranked" to the owner. Because it is derived, every path that re-reads
`/api/setup` (a finished sync, a finished run, the per-post rank) keeps it correct with no extra
wiring. The dot is decorative (`aria-hidden`); the count is in the icon's `title` and stated in
full by the panel, so it is never the only channel.

**An unranked card carries a hollow badge, and it ranks THAT post** (`renderEmptyScoreChip`).
"Absent score = never ranked" is unchanged - the badge shows a dash, wears a dashed outline rather
than the scored chip's fill, and says "Not ranked yet" in its accessible name, so it can never read
as a zero. Pressing it opens the SAME confirmation with a one-post scope (`rankOneTarget` in
`app.js`, `confirmCostOne`/`confirmLabelOne`), which is the only place `{ confirm: true }` is sent.
Server side it is `POST /api/bookmarks/:id/rank`, which carries every gate `POST /api/rank` does in
the same order - confirm, `ranking.blocker()` re-checked, no racing a sync or a run - and differs
only in shape: one bookmark is one call, so it is awaited and answers with the new score, the
`RankSummary` and the run's log lines (the `reportRankerBilling` tag first), which the client paints
into the shared strip. `RankWiring.rankOne` is assembled from the same `buildRanker` +
`reportRankerBilling` + `rankBookmarks` pieces; `RankOptions.bookmarkIds` NARROWS the normal
selection rather than bypassing it, so a second press on a bookmark already current under the
rubric is a free no-op. When ranking is blocked the badge spends nothing and opens the ranking
panel, which is where the cause is stated in full - never a dead control and never a bare tooltip.
The chip is patched in place (`patchScoreChip`), so no X embed reloads.

## The rubric editor: named, versioned ranking rules (issue #102)

The rubric is no longer a constant in this repository. It is **named presets** the owner authors in
the ranking popover ("Manage ranking rules"), and two decisions of the owner's shape everything here:
FULL authoring (question, levels and weight per dimension, plus add/remove/reorder), and **scores
kept per preset** - a switch never wipes anything.

**Manage and select are two different controls (the manage/select split).** The "Manage ranking
rules" dialog is MANAGE-ONLY - create, edit, duplicate, delete - and does not choose which preset is
active; that choice lives in the ranking panel's own picker, right above the dialog's entry point.
The `.rank-rules` block (picker + "Manage ranking rules") is the FIRST content in `#rank-panel`,
above "Rank now", the coverage/unranked line and the paid blocker (owner feedback after #119: the
rule in force must be visible before the button that spends against it, and Tab order follows the
same DOM order) - keep it there; do not let a later addition push it back down.
Both read and write the same `/api/rubric*` surface (the select action is `PUT /api/rubric/active`,
unchanged since #102), so there is still only ONE place `resolveActiveRubric` resolves from - this
split only relocates which UI control calls that route. The picker is a searchable ARIA combobox
styled like the pi model picker (issue #118: `.model-picker-*` CSS classes, reused directly rather
than duplicated), NOT a native `<select>`; its pure entries (label, coverage meta, switch-warning
hint, "Active" badge) are `XBORubricEditor.pickerEntries` in `rubric-editor.js`. Picking an entry
calls `activateRubricPreset` in `app.js`, which is unchanged from before the split except for WHERE
it is invoked from. The score chip's hover detail and accessible name also name the active preset
(`describeScore(score, presetName)` in `sort-order.js`, `presetName` optional and additive), read
off `setupState.ranking.preset.name` - already carried on `/api/setup`'s `ranking` block before this
split, so no new server surface was needed for it.

- **The built-in preset is synthesized, never stored** (`src/rank/preset-store.ts`). That is what
  makes it impossible to lose, keeps it following `XBOOKMARKS_RANKER_INTERESTS` as it always has,
  and gives a fresh install a complete answer with no document at all. It cannot be renamed, edited
  or deleted; the editor offers it as clone-to-edit, and deleting the ACTIVE preset falls back to
  it (never to "the next one", which would not be the same answer twice).
- **A version is derived from CONTENT, never from identity** (`rubricVersionFor` in
  `src/rank/rubric.ts`). Renaming a preset is free; changing a question, a level or a weight makes
  it a different scale. Two presets with identical rules therefore SHARE a version - correct, and
  what stops the owner paying twice for one scale. The one deliberate alias: dimensions equal to
  the built-in set resolve to the tag it has always carried (`v1`, or `v1-i<digest>` with
  interests), so a library already ranked is not re-billed just because the rubric became editable.
  **Preserve that alias**, and keep the dev seed writing under `buildRubric().version` - a seeded
  row under any other tag correctly renders as unranked.
- **Interests augment the BUILT-IN preset only.** A custom preset shows every question it asks in
  the editor, so nothing may be appended to it behind the owner's back.
- **`resolveActiveRubric(db, interests)` is the ONE place the active rubric is resolved** - the
  CLI (`buildRanker`), the in-app run (`pending`) and the viewer (`ServerOptions.rankerInterests`)
  all call it, so the three cannot disagree about which scale is current. `cmdServe` must keep
  passing `rankerInterests`, or a viewer started with interests set reads a freshly-ranked library
  as unranked.
- **Validation is `validatePreset` (`src/rank/presets.ts`), pure**: >=1 dimension, each with a
  non-empty question, >=2 levels and a positive weight, unique keys, unique name, plus cost caps.
  `rubric-editor.js` mirrors the same rules and wording so a problem shows before the round trip;
  the server stays authoritative.
- **Paid-safety is unchanged and is the reason this dialog may exist.** `/api/rubric*` (list,
  create, update, delete, select) needs nothing but `db`, is fully live on a `buildServer(db)`, and
  NEVER calls TypeSafe. Selecting a preset nothing was scored under only surfaces those bookmarks
  as unranked (the #98 dot, the hollow badge, `/api/setup`'s `ranking.scored`, the #97 Top-score
  gate) and offers a re-rank - it does not start one. `rubric-api.test.ts` counts scoring attempts
  and asserts zero across every editor action; keep that assertion. A write is refused 409 while a
  sync or a ranking run is going, since a run in flight is writing rows keyed by the active version.
- Frontend: `src/web/public/rubric-editor.js` (`XBORubricEditor`) is the pure, unit-tested half;
  `app.js` owns the markup - one dialog with two views (the sets, and the authoring form), because
  a ~400px viewport has no room for both. The dialog's list view is informational only since the
  manage/select split (no radio, no click-to-activate - an `.rubric-item-active-badge` states which
  one is active); the ranking panel's own picker is the only place that changes it. A change to the
  rules has exactly a finished run's consequences, so both the picker and the dialog's create/edit/
  duplicate/delete reuse `refreshAfterRank`/`afterRubricChange` rather than restating the refresh.
  Levels are auto-growing textareas, not inputs: they are the tuning surface the model reads, and a
  field showing two of their four lines hides the thing the editor exists for.
- `sort-order.js`'s `DIMENSIONS` is now a register of NICER NAMES for the questions this tool
  ships with, not the set of questions that can exist: an authored dimension is labelled from its
  own key (`humanizeDimensionId`) and the chip says "Ranking score", not "Learning value" - the
  owner writes the questions, so the chip cannot claim to know what the number measures.
- **The ranking panel has TWO independent coverage sources, and both must be refreshed after a
  sync or a run.** `#rank-coverage`/the unranked dot read `setupState.ranking` (`/api/setup`,
  already re-read by `refreshAfterSync`/`refreshAfterRank`/`applyRankedOne`). The active-rules
  picker's OWN hint (`#rank-rules-hint`, and each entry's meta/hint in the dropdown) reads a
  SEPARATE `rubricState` (`/api/rubric`'s per-preset `scored` + `total`), loaded once at boot and
  otherwise only touched by rubric-editor actions (`afterRubricChange`) - a sync or a completed run
  used to leave it showing pre-event numbers even though the main coverage line was already
  correct. `refreshRubricState()` in `app.js` is the fix: a background re-fetch of `/api/rubric`
  that never resets `rubricLoadState` to "loading" (so it cannot interrupt an open dropdown's
  query), called from `refreshAfterSync`, `refreshAfterRank`, and `applyRankedOne` (the per-post
  rank) alongside their existing `fetchSetup()` call. Regression coverage:
  `ranking-view.test.ts`'s "the active-rules picker's coverage (ranking-menu refresh)" describe
  block. Any NEW per-preset number added to the picker must be re-derived here too, not just from
  `/api/setup`.

## Categorizer comparison (`eval-categorizers`, issue #83)

An OPTIONAL, PAID, off-by-default CLI command that answers "which assignment pass files MY
bookmarks better" with a Markdown report in gitignored `data/eval/`. `src/eval/` is split the way
`src/rank/` is: `compare.ts` (the metrics) and `report.ts` (the document) are PURE - no DB, SDK,
clock or I/O - `jev.ts` holds the Jev side, `run.ts` orchestrates, `build.ts` is the single paid
gate. There is deliberately NO in-app trigger: like `rank`, a per-token run gets no button. This is
the sanctioned CLI-only exception to web-app-first.

The design is one idea: **hold the taxonomy fixed**. `runCategorizerEval` designs ONE fresh tree
(pass 1, always Claude), then files every bookmark into THAT tree with both methods from ONE shared
`buildArticleContext`. Pass 1 cannot be Jev, so with the tree and the context identical the filing
pass is the only variable - which is what makes a difference attributable to the method rather than
to taxonomy randomness. Change either and the comparison stops meaning anything.

**The live DB must stay byte-identical, and that is enforced structurally, not by care.** The fresh
tree is materialized (via the real `materializeTaxonomy`, so it has a real run's depth cap and
case-insensitive sibling merge) into a THROWAWAY database in a temp dir, removed in a `finally`;
filings are compared in memory, so `storeCategorizedBatch` is never called; and the article context
goes through `ReadThroughMetadataCache`, which reads the live caches and buffers writes in memory -
an eval must not even populate `article_link_metadata`, which a normal `run` would. The integration
test asserts a full before/after snapshot, and both halves of that guarantee are mutation-checked.

Two reuse decisions worth keeping: the Jev side composes `buildBookmarkState` + `toWalkTree` +
`walkTree` directly rather than wrapping `TypeSafeCategorizer`, because `Assignment[]` throws away
the per-bookmark confidence and the "stopped at a confident ancestor" flag the report is built on
(the composition is behaviourally identical - the categorizer has no other behaviour). And token spend is metered by
`meteringFetch` riding on the SDK's own injectable transport, so the live client grows no counter
and the cost reporting is exercised offline.

Paid safety mirrors the ranker gate for gate, and the ORDER matters: `requireEvalCategorizersCredentials`
(`src/config.ts`) checks `XBOOKMARKS_EVAL_CATEGORIZERS` BEFORE `TYPESAFE_API_KEY`, so a key left
over from a categorization or ranking experiment can never start a paid run on its own; an
unrecognized value is `off`, never an opt-in; and selecting `XBOOKMARKS_CATEGORIZER=typesafe` for
real syncs does NOT turn this on - they are different decisions. `--dry-run` deliberately needs
neither gate (sizing the bill is how an owner decides whether to opt in) and makes no call at all,
not even the free-but-quota-burning taxonomy pass. Walk tuning is read from `config.typesafe`, the
same knobs a real sync would run under, so the comparison judges the method the owner could turn on.

Tests are entirely offline and must stay that way: `integration.test.ts` runs the REAL eval and the
REAL SDK against a local `http` server standing in for the API, with a fake `LlmRunner` for the
Claude half. Never let a test reach `api.typesafe.ai`, and never make a real Jev call to validate a
change here.

## Quoted-post content, and structured content for a ranker

A quoted ORDINARY post's content (author + text + created_at) is captured from the same
`includes.tweets[]` the bookmarks/lookup request already expands via `referenced_tweets.id` - no
second X API call - and stored in `quoted_posts` (`src/db/database.ts`, keyed by the quoted post's
own id, mirroring the `x_articles` pattern). A quoted post that hosts an X Article is left OUT of
`quoted_posts` on purpose - its body lives solely in `x_articles`, joined the same way via
`bookmarks.quoted_post_id`, so it is never duplicated.

`src/content/bookmark-content.ts`'s `BookmarkContent` assembles a bookmark's full content into
named, self-describing parts (`post`, `quotedPost`, `linkedArticle`, `xArticle`, each carrying a
`kind` label) for a downstream content-scoring/re-ranking tool that must never have to guess what a
piece of text represents - which the Jev ranking pass above now is. `linkedArticle.body` is included
only when the reader-view extraction (the #4 `articles` cache) is already cached - it stays lazy, never fetched by this read. Exposed as
pure DB reads via `GET /api/bookmarks/:id/content` and a paged `GET /api/content` (see the README's
"Structured bookmark content" section for the exact shape); no ranker logic lives here - this is
data plumbing only.

## Local-trust hardening (security review, 2026-09-22)

Four invariants from an audit of `main` at `03f016e`. All four are about the app trusting its
ENVIRONMENT, which is where a localhost tool is least defended - the attacker is either the content
it ingests by design or a page the owner already has open.

- **Every outbound article fetch goes through the host policy** (`src/articles/host-policy.ts`).
  A bookmarked link is attacker-chosen content that `runIngest` fetches automatically, so the
  fetcher refuses any destination in loopback/private/link-local/unique-local/CGNAT or
  special-purpose space (multicast, reserved, documentation, benchmarking), including every IPv6
  form that carries an IPv4 address (mapped, compatible, SIIT, NAT64 `64:ff9b::/96`, 6to4), which
  is judged by the embedded IPv4 address. The policy has TWO halves and both run on every hop:
  `check(url)` before the request (scheme + a literal-address host, which the OS never resolves),
  and `lookup`, the CONNECT-TIME resolver `HttpArticleFetcher` hands undici through a per-fetch
  `Agent({ connect: { lookup } })` (`undici` is a direct dependency for this; the fetch is
  undici's own, never the global one). A hostname is resolved ONCE, by the connection itself: it
  is refused when ANY record is disallowed, and a failed resolution fails the connection. Never add
  a separate check-time DNS lookup back - two resolutions let a TTL-0 DNS server answer them
  differently, which was review 2's finding 18. `HttpArticleFetcher` also walks redirects ITSELF
  (`redirect: 'manual'`) so each HTTP hop and each `<meta refresh>` interstitial hop gets a fresh
  `check` and connects through the same lookup; `redirect: 'follow'` would hide the intermediate
  hops - do not go back to it. The body is read with a cap (`MAX_ARTICLE_BYTES`, 5 MB, counted
  after decompression). The one escape hatch is `XBOOKMARKS_ALLOW_PRIVATE_FETCH` (off by
  default), for an owner indexing an intranet. Offline test seams: `createHostPolicy`'s injectable
  `lookup` (whatever it answers is where the socket really goes, so never stub a name to a PUBLIC
  address - that would really connect; a test lets a loopback port through `check` to stand in for
  a public hop) and `HttpArticleFetcherOptions.fetch`. Never let a test resolve a real name.
- **The viewer refuses a foreign `Host` or `Origin`** (`installLocalOriginGuard` in
  `src/web/server.ts`). Binding to `127.0.0.1` stops a LAN peer but not DNS rebinding, after which
  the attacker's page is SAME-ORIGIN and CORS is irrelevant - with no auth anywhere, that reaches
  the irreversible `DELETE /api/categories/:id`. The allowed set is `127.0.0.1|localhost|[::1]`
  at the port the server ACTUALLY BOUND (`app.server.address()`), so an overridden
  `XBOOKMARKS_WEB_PORT` and a test's ephemeral port both work with no wiring. A server that never
  listened has no socket to rebind, so the guard stands down - that is what keeps the
  `buildServer(db)` + `app.inject()` route tests working. The `Origin` half covers the body-less
  `POST /api/sync` / `POST /api/x-login` a cross-origin form could otherwise submit, and is
  SKIPPED for GET/HEAD - so no route with a side effect may be a GET, which is why the summary is
  `POST /api/bookmarks/:id/summary` (a cache miss fetches, calls a possibly paid model and writes a
  row; a cross-site `<img>` could reach it as a GET). The backstop is the `Sec-Fetch-Site` half:
  any `/api/` request (raw path or matched route) a browser labels `cross-site` or `same-site` is
  refused whatever its method, and it applies even on a never-listening server.
- **A reset is a LIBRARY wipe, never a configuration wipe** (`Database.resetLibrary`). `run_state`
  is cleared by naming the keys that ARE library state (`RESET_CLEARED_STATE_KEYS`: the sync cursor
  and last-synced stamp), so every other key - `rubric_presets`, `root_order`, `app_settings`, the
  X refresh token - survives by DEFAULT. The old keep-list destroyed the owner's authored rubric
  presets, which also reverted the active preset and re-flagged the whole library as unranked
  (scores are keyed by rubric version, issue #102) - an invitation to pay to re-rank under rules
  the owner never chose. A new `run_state` key has to opt IN to being cleared.
- **The database file is `0600` in a `0700` directory** (`restrictToOwner`, the `Database`
  constructor). It holds the long-lived X refresh token in plaintext beside every bookmark, so it
  is a secret of the same class as `credentials.json`, which the credential chain already writes
  `0600` and refuses to read when looser. Best-effort (try/catch): Windows has no such mode.

The `.env`-from-`process.cwd()` gap deferred here was closed later (security review 2, #3/#8) -
see the credential-chain constraint above.

## MCP endpoint for AI assistants (`src/mcp/`)

"Ask your bookmarks from the AI harness you already use" - the app has no chat model of its own. The endpoint is part of the viewer, `POST /mcp` (Streamable HTTP, official
`@modelcontextprotocol/sdk`, pinned EXACTLY), so it exists only while `serve` runs. **Stateless**: a
fresh `McpServer` + transport per request (`installMcpEndpoint` in `http.ts`); GET/DELETE answer 405.
Refusal order: the viewer's Host/Origin/`Sec-Fetch-Site` guard (`installLocalOriginGuard` now covers
`/mcp` like `/api/`), then 404 while turned off (the default), then 401 without the bearer token.
The gate (`refused` in `http.ts`) returns a plain boolean: a Fastify `reply` is a THENABLE, so an
async gate that returned it and was awaited resolved to `undefined` and the handler ran the tool
after sending the 401 (phase 1 shipped that; harmless for reads, a real bypass for a write).

- **Token** (`access.ts`, `run_state` `mcp_access`): only a SHA-256 hash is stored, compared with
  `timingSafeEqual`; the plaintext exists in exactly two responses (first `PUT /api/mcp {enabled:true}`
  and `POST /api/mcp/token`). The page shows it ONCE (issue #141): "Done", closing Settings
  (`forgetMcpToken` in `setPopoverOpen`) or any later response drops it, and it is never put in
  storage. Afterwards only `tokenHint` (`maskMcpToken`, derived and stored at generation; a
  pre-mask row's bare last-4 is shown in the same shape) and the date identify it. Connect-from
  snippets NEVER carry the token - always `<YOUR_TOKEN>`. Regenerate revokes; off/on keeps
  the token. Settings UI: the "AI assistants (MCP)" group in the gear panel, words and snippets in the
  pure `mcp-settings.js` (`XBOMcpSettings`), snippet URL from the port the server actually bound.
- **Read-only contract; the only writes are the three LIST tools** (`tools.ts`): every tool is a
  `(db, args)` read returning compact JSON with bounded pages and `truncated` flags (`get_list`
  returns a whole list - at most `SHOW_MAX_POSTS` - with full post text, in the order the posts were
  put in it: `getAssistantListBookmarks`'s `sort: 'list'`), except `show_in_app` (creates an
  assistant result list, `assistant_lists` + `assistant_list_items`, see below), `update_list`
  (rename / note / append / remove, sharing `show_in_app`'s validation helpers; refuses to empty a
  list) and `delete_list` (the Lists bin's `deleteAssistantList`, `destructiveHint: true`) - never a
  filing, move, re-categorize or post delete. No other tool may write, and none may read
  `run_state` beyond `getLastSyncedAt` - settings, the X refresh token, keys and the MCP token must
  stay unreachable (`mcp.test.ts` asserts it and snapshots the DB around every read tool).
  Descriptions mark post/article/summary text as untrusted. Any further write tool is a deliberate,
  separate decision.
- **Assistant result lists** (`show_in_app`): validated against the library (unknown ids reported,
  none found = nothing created), capped (`SHOW_MAX_POSTS`, title/note length, `MAX_ASSISTANT_LISTS`
  - lists are never auto-pruned, the tool refuses instead). Items cascade from `bookmarks`, so a
  deleted post leaves every list; `resetLibrary` clears the lists. Viewer side:
  `src/web/assistant-lists.ts` (routes + an in-process `AssistantListEvents` fan-out to a
  same-origin SSE stream, `GET /api/assistant-lists/events`, which `createMcpServer`'s
  `onListCreated` / `onListUpdated` / `onListDeleted` publish to as `created` / `updated` /
  `changed` - wired ONCE as `listAnnouncements` in `server.ts` for both `/mcp` and the chat); the
  client re-reads the index on every stream (re)connect, and an `updated` re-reads an open list in
  place (`receiveAssistantListUpdate`; an update never resets `viewed_at`). In
  `app.js` an open list is `activeList` with `selectedCategoryId = null`: no tabs/sort/paging, the
  card handlers read `activeList` so nothing drops out, `categoryCounts` is a throwaway object, and
  every flow that resets the pool (sync, rank, category delete) calls `refreshOpenList`. A new such
  flow must too. Titles/notes are an assistant's words: `textContent` only
  (`assistant-lists-view.test.ts` pins it). Pure half: `assistant-lists.js` (`XBOAssistantLists`).
  The Lists page's ORDER is server state too: `assistant_lists.position` (a new list is inserted
  at 0, every other shifts down), moved by `PUT /api/assistant-lists/:id/position { beforeId }` -
  an anchor, not an index, so a list arriving mid-move cannot shift where it lands - which
  publishes `changed`. The page's filter (title or note) is per-page and disables the handles.
  "New" is SERVER state: `assistant_lists.viewed_at`, stamped by `POST /api/assistant-lists/:id/viewed`
  on the first open (never by the GET), which publishes `changed` so every tab's count follows;
  lists that predate the column migrate as viewed. The client marks it optimistically on open.
  A list row shows the category tree's own `.tree-counts` badges from `AssistantList.unread`, read off
  the per-BOOKMARK `read` flag, so it cannot disagree with a category; the read and delete bookmark
  routes publish `changed` when the post is in a list (`isInAssistantList`), which is how every
  tab's badges follow. The note / count / sent time live behind each row's info button
  (`#list-info`, one `<body>` popover); the list view has no header. A list is ordered by the
  same `#sort-bar` with exactly a category's options and default (Newest / Top score), under its
  OWN stored scope (`XBOSortOrder` `scope: "list"`, keys `xbo:list-sort-*`;
  `GET /api/assistant-lists/:id?sort=&dir=`). There is deliberately no "assistant's order" option
  in the viewer: `show_in_app` accepts posts in any order and `position` is never displayed there -
  only the MCP `get_list` reads it.
- **Search** (`src/db/search.ts`): FTS5 table `bookmark_fts`, one row per bookmark, kept current by
  TRIGGERS on the seven source tables (`post_media` included - image text is its own `images` column) (every trigger re-derives the affected documents from ONE SQL
  definition), so a new write path needs no index code. SQL cannot strip HTML, so
  `Database.saveArticle` also stores `articles.content_text`. Bump `SEARCH_INDEX_VERSION` when the
  document or triggers change - a mismatch rebuilds on open, which is also the migration. Raw query
  text never reaches `MATCH` (`buildMatchQuery` quotes every term); every-term first, any-term fallback.

## In-app "Ask Claude" chat (`src/chat/`, top bar bot icon left of the gear)

Claude Code driven through the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`, pinned EXACTLY,
ESM-only so `sdkQuery` loads it with a real `import()` like pi-ai) on the owner's SUBSCRIPTION login -
Anthropic's own binary, the same class of route as `claude-cli`. `src/chat/claude.ts`'s
`replyOptions` is the whole contract and `claude.test.ts` pins every field: `subscriptionEnv` strips
`API_CREDENTIAL_ENV_VARS` (key, auth token, base URL, Bedrock/Vertex/Foundry), `settingSources: []`,
`tools: []` (no shell/files/web), `strictMcpConfig: true`, `allowedTools` = exactly
`MCP_TOOL_NAMES`, `permissionMode: 'dontAsk'`, `persistSession: false` (history is the app DB's
`chat_conversations`/`chat_messages`, re-sent per reply by `chatReplyPrompt`), `maxTurns`.

- **The tools ARE the MCP endpoint's server**: each reply hands Claude Code a fresh
  `createMcpServer(db, ...)` as an in-process `{ type: 'sdk', instance }` server (the SDK only calls
  `instance.connect`; the cast is a CJS/ESM typing twin). Never re-declare tools with the SDK's
  `tool()`; a new MCP tool reaches the chat by being added to `MCP_TOOL_NAMES` (`mcp.test.ts`
  asserts that list equals the registered set). Works with `/mcp` switched off, no token;
  the list writes publish through the same `assistantListEvents`, so the existing toast/Lists flow
  handles them; a chip offers "Open list" when `XBOChatView.opensList` says so (`show_in_app` /
  `update_list` answers carry `listId`). Status (`GET /api/chat`) and the send gate reuse `claudeCliStatus` (the `claude-cli`
  probe). Routes: `src/web/chat-routes.ts`; a reply is POST + SSE-framed stream, Stop is
  `POST /api/chat/replies/:requestId/stop`, a closed request aborts Claude Code, and an exchange is
  stored only once written (a stopped one is kept, marked `stopped`). Chats are not library state: a
  reset keeps them.
- **Never make a real Claude call to test it.** `src/chat/scripted-query.ts` is the offline `QueryFn`
  (plays text/tool turns and runs each tool against the real in-process server); tests use it, and
  `scripts/serve-chat-demo.js [db] [port]` serves the viewer with it for browser work
  (`CHAT_DEMO_DELAY_MS` slows the stream to watch Stop/working states).
- Frontend: `chat.js` (DOM) + pure `chat-view.js` (`XBOChatView`); replies render ONLY through
  `renderSummaryMarkdown` (links get `target=_blank`), everything else is `textContent`. The drawer
  overlays the posts and only pads `.main-column` at >=1180px (cards move, never resize - the #86
  rule); it owns Escape (`stopPropagation`). A chip's "Open list" fires `xbo:open-list`, which
  `app.js` answers like the arrival toast's Open.

## In-app post search (`src/search/`, top bar, issue "post search")

The app UI now uses the FTS5 engine described above (`src/db/search.ts`), through an
X/Twitter-style query syntax parsed and resolved the SAME way for the viewer and the MCP tool -
`search_bookmarks`'s `query` now accepts this syntax too, documented in its own tool description.

- **`src/search/query.ts`'s `parseSearchQuery`** is the PURE, DOM-free parser (one regex over
  `from:`/`category:`/`list:`/`since:`/`until:`, `"phrases"` and `-exclusions`): no DB, never
  throws (a malformed operator value is just dropped), safe to re-run on every keystroke. A
  CLIENT-SIDE mirror of its token shape lives in `search-suggest.js` for the autocomplete dropdown
  only (`activeToken`) - approximate on purpose (good enough for "what's being typed right now"),
  since the real parse always happens server-side.
- **`src/search/engine.ts`'s `runSearch(db, opts)`** is the ONE place that resolves `category:`/
  `list:` NAMES against the live tree/lists (reusing `resolveCategoryRef`/`categoryTreePaths` from
  the new `src/categorize/category-ref.ts`, extracted out of `mcp/tools.ts` so the MCP tool and the
  web route can never disagree about what a name means or how an ambiguous one is reported) and
  calls the extended `Database.searchBookmarks` (now takes `categoryIds`/`listIds`/`authors`/
  `excludeQuery`/`sort: 'relevance'|'recent'|'score'`, additive and back-compat with every existing
  caller). An unknown `category:`/`list:` name throws `SearchQueryError`, caught at each boundary
  (400 for `GET /api/search`, a `ToolInputError` for the MCP tool). `from:` is STRICT to
  `bookmarks.author_username` (never a mention or a quoted author) via a plain `LOWER(...) IN (...)`
  filter; `-exclusion` is its own `NOT IN (SELECT rowid ... MATCH)` subquery rather than living
  inside the main MATCH expression, which is what lets it work even with zero include terms (FTS5's
  `NOT` needs a left operand). `category:`/`list:` repeated = OR; different operators = AND; a
  legacy MCP `category`/`after`/`before` arg ORs/overrides into whatever the query text also names.
- **`GET /api/search?q=&sort=&dir=&offset=&limit=`** (`server.ts`) mirrors
  `/api/categories/:id/bookmarks`'s shape/caps/guards exactly, plus `mode` (`all`/`any`/`none`) and
  the echoed `query`. `sort` defaults to `relevance` (bm25 when there's a usable text query, else
  the historic newest-first fallback - same rule `Database.searchBookmarks` already used for an
  unset `sort`, so old callers are untouched); `recent` orders by `ingested_at` like a category view,
  not `post_created_at`. `GET /api/search/authors` (`Database.getDistinctAuthors`) backs the bar's
  `from:` autocomplete; `category:`/`list:` suggestions are drawn from data already loaded
  client-side (`categoryIndex`'s node paths, `assistantLists`) - no extra endpoint for those two.
- **The viewer treats an active search as a THIRD view mode**, alongside a selected category and an
  open assistant list (`activeSearch` in `app.js`, mirroring `activeList`): `selectedCategoryId`
  goes `null`, the filter tabs stay hidden (never a search concept), and `fetchPage`/`loadMore`/
  `renderCountLine`/`sortScope`/`currentSortField`/`currentSortDir`/`renderSortBar` all branch on
  it the same way they already branched on `activeList`. The floating sort pill gains a `Relevance`
  radio (`sort-order.js`'s `SORT_ORDERS`, appended LAST so index 0 stays `recent` - the fallback for
  an unknown field and the pre-existing default - untouched for every other caller), hidden via the
  `hidden` attribute outside search (there is no ranking signal to order a category/list by, so
  unlike "Top score" it is omitted entirely, never merely disabled); its direction toggle is hidden
  too (`XBOSortOrder.hasDirection`), since bm25 has no meaningful reverse. Opening the bar
  (`#search-open`, now `aria-controls="search-bar"`) changes nothing on screen by itself; only
  actually searching (debounced typing or Enter) leaves the current view, after remembering it
  in-memory only (`searchPreviousView` - never written to storage, so a reload MID-search restores
  the pre-search view, never the search itself) for Close/Escape/an emptied bar to restore via
  `selectCategoryById`/`openAssistantList`/`showNothingSelected`. The magnifier therefore no longer
  opens the sidebar's OWN category filter (`#category-search`) - that stays reachable only from the
  Categories page.
- **The results header never adds its own quote marks** around the echoed query
  (`search-bar.js`'s `headerText`/`emptyMessage`) - a `"phrase"` or a `from:"Name"` value already
  carries its own, and wrapping those again would visibly double them (`""phrase""`).
- **The info popover's content is a plain array** (`search-bar.js`'s `HELP_OPERATORS`), rendered
  once into `#search-help-list`; it opens on hover (`pointerenter`, mouse only) / `:focus-visible` /
  click, the identical pattern the score-chip breakdown popover already uses - keep the two in step
  if this interaction model ever changes.

## Paid pi-ai paths (security review 2, #19/#20)

- **No call is ever sent without an output cap.** `createLlmFactory`'s `paramsFor` fills
  `maxOutputTokens` from `outputBudgetFor` (`src/llm/output-budget.ts`, where each role's number
  and its reasoning live) when nothing explicit is set; `completeOnPi` adds `REASONING_ALLOWANCE`
  for the effort in force (`outputCeiling`), capped at the model maximum. Left unset, pi used the
  model maximum (128k for Sonnet 5.5). `claude-cli` ignores the param (subscription, no per-token
  bill) - wiring it there is untested against the real CLI, so do it deliberately if ever.
- **A failed summary is held, not repeated** (`src/web/summary-backoff.ts`): the summary POST
  answers 429 with the held failure for `SUMMARY_FAILURE_BACKOFF_MS`, and only the owner's
  `POST /api/bookmarks/:id/summary/retry` (Origin-guarded, so never cross-site) goes past it.
- **Point-of-spend notices come from the server**, never inferred client-side:
  `/api/summary-status` carries the summary role's `spend` (the "Paid" tag on Summarize), and
  `createSyncSpend` (`sync-job.ts`) derives the NEXT sync's per-token passes from the settings
  the run will use: pass 1 on every sync (it runs whenever there is anything new), and the filing
  model or Jev.
  A non-empty answer makes `POST /api/sync` refuse without `{ confirm: true }`; the client
  POSTs unconfirmed and opens `#sync-confirm-modal` from the 400's `paidPasses`, so a
  just-saved setting can never be started unconfirmed. Wording is `paid-spend.js` (`XBOPaidSpend`).

## Live vs. tested

The live OAuth browser consent and the vault-injected run are performed by the operator. Automated
validation uses fixtures/mocks for both the X API (`XClient` interface) and the LLM
(`BatchCategorizer` interface); keep those seams so tests stay offline.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
