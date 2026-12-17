# V1.2.0 — Essentia V4 story-direction changes

The v1.1.0 persistence/recovery journal and schema are unchanged. V4 chats opt into bounded novel delegation via `[ESSENTIA V4 NOVEL MODE]` in their per-chat Series Bible notes. Native Continue or `[NOVEL CONTINUE]`/`continue`/`go on`/`next` invokes it; otherwise direct player input controls the story. The extension keeps manual V4 arc summaries as a durable spine while allowing evidence-backed current objectives and completed beats to update. Existing V3 chats retain direct player control. Use blank Send (the active V4 preset replaces it with `[NOVEL CONTINUE]`) for a fresh assistant reply; native Continue may append to the previous assistant message. No timer or automatic unattended novel generation. Quiet/raw updates still reconcile visible events only.

# Essentia Story Architecture (SillyTavern UI extension) — v1.1.0

A **story-state manager**, not an author. It keeps the *structure* of an ongoing fantasy novel (series objective, arcs,
threads, character arcs, heroine relationship states, progression, factions, continuity) in the **current chat's metadata**,
injects a compact block into every normal generation, and periodically reconciles recent chat events into that state
using a background (quiet) generation. The language model remains the storyteller.

## Install

**This V3 user-data backup already includes the extension** under `extensions/essentia-story-architecture/`; you do not need to copy it separately after restoring that backup.

1. Copy this folder to `SillyTavern/data/<your-user>/extensions/essentia-story-architecture/`
   (or `public/scripts/extensions/third-party/essentia-story-architecture/` for a server-wide install).
   Or push it to a Git repo and use *Extensions → Install extension* with the repo URL.
2. Reload SillyTavern. Open **Extensions → Essentia Story Architecture** (settings drawer) and the wand menu entry
   **Story Architecture** (toggles the panel).
3. In a chat, open the panel → **Initialise for this chat**. Nothing runs in a chat until you do this.

## File tree

```
essentia-story-architecture/
├── manifest.json          display name, js/css, generate_interceptor = essentiaStoryArchitectureInterceptor
├── index.js               entry: registers the interceptor and event hooks (no business logic)
├── style.css              panel styling (uses ST theme variables)
├── package.json           {"type":"module"} + test scripts (ignored by SillyTavern)
├── README.md / TESTING.md
├── src/
│   ├── constants.js       ids, enums, limits, default settings
│   ├── util.js            ids, hashing, clipping helpers (pure)
│   ├── schema.js          state shape, local validator, model-facing JSON Schema (pure)
│   ├── migrate.js         versioned state/meta migration (v0→v1 implemented)
│   ├── proposal.js        parse model JSON, grounding + agency validation, safe apply (pure)
│   ├── inject.js          compact budgeted Story State text + ST injection helpers
│   ├── interceptor.js     per-generation logic (verify → render → inject; clears on quiet)
│   ├── store.js           chat-metadata persistence, snapshots, rollback, branch handling
│   ├── durability.js      per-chat recovery journal and account recovery mirror
│   ├── reconcile.js       scheduling, prompt, quiet/raw generation, validate, commit
│   ├── actions.js         manual controls (edit/archive/resolve/restore/import/export)
│   ├── ui.js              settings drawer, floating compact panel, manager popups, debug view
│   ├── debug.js           last injection / last update result / event log
│   └── ctx.js             the only module touching SillyTavern globals (context, settings, toasts)
└── test/
    ├── run-tests.mjs      38 unit tests (pure modules)
    └── harness.mjs        24 integration tests against a fake SillyTavern context
```

## How it satisfies the brief

| Requirement | Implementation |
|---|---|
| 1 Per-chat state | `chatMetadata["essentia_story_architecture"]` is primary. v1.1.0 adds a per-account, exact-chat-keyed browser journal and bounded current-state recovery mirror. |
| 2 Bible, arcs, threads, character arcs, heroines, progression, factions, continuity | `schema.js` state shape (v1) |
| 3 Compact delimited injection every normal generation | `[STORY STATE … ] … [/STORY STATE]` via `setExtensionPrompt`, set by the manifest `generate_interceptor` |
| 4 Never whole history / lore | Only current, active items; per-section caps; relevance ranking (pinned + names in the last 6 messages); character budget; bible = title, objective, tone, N rules |
| 5 Reconcile every N exchanges via quiet generation | `CHARACTER_MESSAGE_RENDERED` → `scheduleAutoReconcile` → `generateQuietPrompt` (or `generateRaw` if chosen) |
| 6 JSON Schema when supported, local validation, keep old state on failure | Portable schema on Chat Completion only; every result parsed → validated → merged → whole-state validated; any failure keeps the previous state and shows an error |
| 7 Never invent Dragon | Prompt rule + schema has **no** field for the protagonist's side + regex *agency guard* drops items asserting his thoughts/feelings/choices/consent; `heroine.dragon_declared` is manual-only |
| 8 Epistemic status | continuity `kind`: `fact` / `rumor` / `npc_claim` (+source) / `theory` / `mystery`; injected under separate headings |
| 9 Rollback, edit, import, export, migration | Snapshots before every change; JSON section/whole-state editor; export/import; `migrate.js` |
| 10 Compact panel | Floating panel: series objective, active arc + immediate objective, threads, character arcs, harem state, progression |
| 11 Manual controls | Update now, edit/add arc, resolve thread, archive/restore arc, restore snapshot |
| 12 No auto-generated quests/arcs/events | Reconciliation cannot create arcs. It may activate a **predeclared planned arc** and switch the main arc only when transcript evidence supports that transition; unknown arc ids are dropped. |
| 13 Don't alter chat | Injection uses an extension prompt; the interceptor only sees ST's per-generation copy; tested that `chat` is byte-identical |
| 14 Isolation between chats/branches | See below |

### Isolation, branches, swipes, deletes

* **Verified in ST's source:** branches/checkpoints are created with fresh metadata (`{main_chat, integrity}`), so state is **not** copied
  into a branch — it starts empty. The panel offers **Import from parent chat**, which loads the parent's state *and snapshots* and then
  automatically restores the snapshot that matches the branch point.
* Each state carries a **coverage anchor** (index + hashes of the last reconciled messages). If messages are deleted/edited/swiped so it no
  longer matches, the newest matching snapshot is restored automatically (the discarded state stays in Snapshots). A copied-metadata case
  (owner mismatch) is flagged and verified the same way.
* Auto-reconcile **excludes the newest AI reply** (`Wait for the latest reply to settle`), so swiping it never invalidates the state; the
  state lags by at most one reply. For swipe/regenerate the interceptor also refuses to inject state derived from the reply being replaced.
* A result is **discarded** if you switch chats, or any message in its window changes, while the update is running.

### Verified API usage (against SillyTavern `staging` source + docs)

`getContext()` members `chat, chatMetadata, saveMetadata, setExtensionPrompt, generateQuietPrompt, generateRaw, eventSource, event_types,
Popup, POPUP_TYPE, POPUP_RESULT, mainApi, getRequestHeaders`; manifest `generate_interceptor`; interceptor `(chat, contextSize, abort, type)`
receiving a per-generation copy of the chat; `generateQuietPrompt({quietPrompt, jsonSchema, responseLength, skipWIAN})`;
`generateRaw({systemPrompt, prompt, jsonSchema, responseLength})`; events `APP_READY, CHAT_CHANGED, GENERATION_STARTED/ENDED/STOPPED,
CHARACTER_MESSAGE_RENDERED, MESSAGE_DELETED/EDITED/SWIPED`; `#extensions_settings2`, `#extensionsMenu`.
Numeric `extension_prompt_types` / roles are mirrored in `constants.js` because `getContext()` does not expose them.
If `setExtensionPrompt` is ever missing, the interceptor falls back to inserting one transient message into its own array copy.

### V1.0.3 narrative-arc and adult-heroine safeguards

Predeclared future arcs can be promoted from `planned` to `active` when an evidence-backed reconciliation shows that the story has genuinely moved into them. The same update can set the new `main_arc_id`; if the current main arc is resolved without a successor being activated, the main selection is cleared. The extension still cannot invent a new arc, quest, encounter, or future event. Automatic heroine records additionally require an explicitly established age of 18 or older; unknown ages and minors are rejected.

## Settings (global defaults; per-chat on/auto/interval override in the panel)

Injection position/depth/role, max injected characters, bible rules injected, update method (quiet | raw), structured output
(auto = portable schema on Chat Completion only | strict | off), update response length, window size, per-message cap, snapshots kept,
settle-latest-reply, agency guard, debug.

**Debug mode** adds a *Debug* button: exact text injected on the last generation (with budget stats), the latest update result
(window, schema used, raw model output, parsed JSON, dropped items + reasons, warnings, changes), the prompt sent, and an event log.

## v1.1.0 persistence repair

- Native chat metadata remains primary; the exact same character/group and saved chat ID are used for each recovery record. The panel displays these identifiers and the extension version.
- Every write (initialization, import, manual edit, automatic/manual reconcile, no-op coverage, config, snapshots) gets a monotonic persistence sequence. A synchronous browser journal stores the full envelope before any awaited native save. A bounded, separately keyed account-settings mirror stores current state/config/coverage/result without snapshot history. It is queued with ST's documented settings save; it is not independently server-verified.
- On reload, validate and restore a newer recovery copy if native metadata is missing or stale. No global shared story state or fallback based on character display name. New chats and branches remain separate.
- Native save/readback is verified independently, and reports the verified server status or browser-only status. If neither can be verified, an explicit save error is shown. If the local browser is cleared or a different device is used and native metadata never saved, the account mirror can recover the current state but not its full snapshots. Export periodically when the panel reports browser recovery only.
- Settings mirror cap: 200,000 serialized characters per record and 1,000,000 total. If the cap is reached, the full browser journal and native metadata remain available, and a warning is logged. Browser quotas/blocked storage can prevent recovery; the UI will not claim success without verified native or browser persistence.
- A lost/renamed chat filename cannot be safely identified as the same chat. Open the exact saved chat; do not create a new greeting-only chat on each refresh. The corrected full V3 backup repairs the mismatched avatar filename, saved chat pointer, and chat folder.

## Known limitations (read these)

* **Not run inside a live SillyTavern/browser here.** Logic is covered by 38 unit tests, 26 mocked integration tests, and 8 process-restart/persistence scenarios. The live SillyTavern UI and server were not available for this revision. Follow `TESTING.md` once.
* **Quiet update uses the chat context**: `generateQuietPrompt` sends your normal prompt (character card, history) plus the update prompt, so a
  roleplay-leaning model may occasionally answer in prose → rejected by validation, previous state kept. Use **Raw** for an isolated prompt.
  Set the update response length high enough (default 1800); truncated JSON is rejected.
* **No model-specific structured-output assumptions.** The portable schema uses only `type/properties/required/items/enum`. If a source
  ignores it, the prompt still demands JSON and local validation decides. Switch *Structured output* to **Off** if a provider rejects schemas.
* If you press Send while an update is in flight, the two requests overlap (ST has no cross-extension request lock).
* The agency guard is a heuristic (it can drop legitimate items such as “Dragon plans to …” that you wrote yourself; add those manually).
* Auto-rollback restores the newest matching snapshot; manual edits made *after* that snapshot are in the “Discarded by automatic rollback” snapshot.
* Each snapshot is a full state copy inside the chat file; default cap 15.


### v1.0.3 provider schema fix

Removed model-facing enum restrictions from update proposal string fields. The extension uses empty strings to mean no change, and some Chat Completion response-schema validators reject empty enum members (HTTP 500). Local proposal validation still checks allowed statuses, kinds, evidence, and grounding. This avoids provider-side schema rejection without weakening saved-state validation.
