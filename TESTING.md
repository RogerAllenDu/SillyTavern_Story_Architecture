# Test procedure

## A. Automated (no SillyTavern needed) — Node ≥ 18

```
cd essentia-story-architecture
node test/run-tests.mjs     # 38 unit tests: validation, migration, JSON parsing, grounding, agency guard, injection, anchors, schema
node test/harness.mjs       # 26 mocked integration tests
node test/persistence.mjs   # 8 process-restart persistence scenarios (file-backed mocks)
```

## Persistence acceptance (live ST)

1. Open the *saved* V3 chat (not New Chat). Check `v1.1.0` and the exact avatar/chat ID in the panel. The packaged state should be present without initialization.
2. Change the per-chat auto-update interval to 4. Confirm the panel reports a verified server save or browser recovery. Reload the same URL. Arc, objective, and interval must survive. Set interval back to 3 and reload again.
3. After a normal generated reply, update the state; reload and verify the revision/result and objective survive. Repeat after restarting the ST server, using the same browser/profile/origin.
4. Open a different chat or branch; it must not inherit this chat's state. Return to the saved V3 chat and confirm it is restored.
5. Browser-recovery-only is not the same as verified native disk persistence. Export full Story State if the panel reports browser recovery. If both stores fail or the ID changes after reload, capture the panel and the server version, and export current user data after a save. Do not keep reinitializing.

## B. Manual, in SillyTavern (≈20 min). Use a throw-away character + a model you can afford to call.

| # | Do | Expect |
|---|---|---|
| 1 | Install, reload, open the wand menu → *Story Architecture* | Panel appears: “This chat has no Story State”. Extensions drawer shows the settings. |
| 2 | Click **Initialise**, name `Dragon`, set a series title/objective | Panel shows objective. Open chat file (`data/<user>/chats/...jsonl`, first line) → `chat_metadata.essentia_story_architecture` exists. The chat-specific recovery mirror may also exist in `settings.json`; its keys are exact saved-chat identities. |
| 3 | Arcs → *New arc* (title, status active, immediate objective). Make it main | Panel “Active arc” shows it with Edit/Archive. |
| 4 | Enable **Debug mode**, send a message, then Debug → *Last injection* | Exact `[STORY STATE …][/STORY STATE]` text with your arc; “MAIN ARC: …”. Chat history unchanged. |
| 5 | Set injection to *After main prompt*, resend; check Prompt Itemization (🧾 on a message) | Block appears where configured. |
| 6 | Set interval to 2, chat for 4–5 replies | After the 2nd settled reply a quiet update runs (panel “updating…”), then snapshots increase. Debug shows window, schema, raw JSON. |
| 7 | Ask the AI to mention a rumour and an NPC claim | After an update they appear under **UNVERIFIED** (`rumor` / `claim by X`), not under Confirmed. |
| 8 | Write a message where Dragon is described as feeling/deciding something; run **↻ Update** | Nothing about Dragon's feelings/decisions is stored (Debug → dropped: “agency guard”, or never proposed). |
| 9 | Check the state for new arcs/quests you never created | There must be none. Reconciliation may only activate/switch among arcs predeclared in the Series Bible state; it cannot create a new arc. |
| 9a | Finish the current arc after a predeclared arc has become relevant in the transcript | The next predeclared arc may be promoted to active and selected as main; if none is evidenced, main arc clears rather than inventing one. |
| 9b | Mention an adult heroine with an explicit age, an unknown-age woman, and a minor in the transcript | Only the explicitly established adult (18+) may enter the heroine list; the others remain ordinary characters. |
| 10 | Corrupt it: set *Update response length* to 300, run **↻ Update** | Error toast “State update failed — previous state kept”; revision unchanged. |
| 11 | Swipe the newest AI reply several times | State unaffected; Debug injection for the swipe does not contain facts from the swiped reply. |
| 12 | Delete the last 4 messages (or edit a message just before the newest) | Toast: rolled back to snapshot; Snapshots shows “Discarded by automatic rollback”. |
| 13 | Snapshots → *Restore* an older one, then restore “Before restore” | Both work; state returns to the later version. |
| 14 | Edit… → section `threads` → enter invalid JSON / a wrong status | Error toast, nothing saved, text preserved in the editor. Valid edit saves. Resolve / archive buttons work. |
| 15 | Import/Export → Download export; start a new chat, Initialise, Import file | State appears; consistency message shown. |
| 16 | In chat A, make a **branch** at an earlier message | Branch panel: no state (isolation) + toast. **Import from parent chat** → state matches the branch point. Edit the branch state; parent chat unchanged. |
| 17 | Switch chats while an update is running | Result discarded (Debug → status `discarded`); no cross-chat writes. |
| 18 | Switch the API to a text-completion backend / disable structured output | Update still works (prompt-only JSON), Debug shows `schema: none…`. |
| 19 | Disable the extension (master switch) or untick *Inject in this chat* | Nothing injected (Debug → “extension inactive”). |
