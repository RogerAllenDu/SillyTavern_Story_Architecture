// Integration tests against a fake SillyTavern context. Run: node test/harness.mjs
import assert from 'node:assert/strict';

const toasts = [];
globalThis.toastr = new Proxy({}, { get: (_, level) => (msg) => toasts.push({ level, msg }) });

const { EXT_ID } = await import('../src/constants.js');
const store = await import('../src/store.js');
const A = await import('../src/actions.js');
const R = await import('../src/reconcile.js');
const { runInterceptor } = await import('../src/interceptor.js');
const { getDebug } = await import('../src/debug.js');

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log(`  ok  ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`); } };

/** Fake of SillyTavern.getContext() with the members the extension uses. */
function newWorld({ withExtPromptApi = true, mainApi = 'openai', chatLen = 8 } = {}) {
    const w = {
        saves: 0, prompts: {}, quietCalls: [], scripted: [],
        ctx: null,
    };
    const chat = [];
    for (let i = 0; i < chatLen; i++) chat.push({ name: i % 2 ? 'Narrator' : 'Dragon', is_user: i % 2 === 0, is_system: false, mes: `message ${i} text` });
    w.ctx = {
        chat, chatMetadata: { integrity: 'chat-A' }, mainApi, extensionSettings: {},
        getCurrentChatId: () => 'chatA', saveSettingsDebounced() {},
        saveMetadata: async () => { w.saves++; },
        generateQuietPrompt: async (opts) => { w.quietCalls.push(opts); const n = w.scripted.shift(); return typeof n === 'function' ? n() : n; },
        generateRaw: async (opts) => { w.quietCalls.push(opts); const n = w.scripted.shift(); return typeof n === 'function' ? n() : n; },
    };
    if (withExtPromptApi) w.ctx.setExtensionPrompt = (key, value, position, depth, scan, role) => { w.prompts[key] = { value, position, depth, role }; };
    globalThis.SillyTavern = { getContext: () => w.ctx };
    return w;
}
const prop = (over = {}) => JSON.stringify({ schema_version: 1, no_change: false, changes_summary: 'test', current_situation: '', arc_updates: [], thread_updates: [], character_arc_updates: [], heroine_updates: [], progression_update: { rank: '', summary: '', add_abilities: [], add_milestones: [], evidence: [] }, faction_updates: [], continuity_updates: [], ...over });
async function seeded(world) {
    await store.initMeta('Dragon');
    const id = await A.addArc({ title: 'The Ember Throne', status: 'active', summary: 'Claim the throne', immediate_objective: 'Reach Valmoor' }, { makeMain: true });
    await A.editSeriesBible({ title: 'Essentia', series_objective: 'Reunite the realms.' });
    return id;
}
const KEY = 'essentia_story_state';

console.log('storage & isolation');
await t('state lives only in chat metadata, never in global settings', async () => {
    const w = newWorld(); await seeded(w);
    assert.ok(w.ctx.chatMetadata[EXT_ID].state.arcs.length === 1);
    const { getSettings } = await import('../src/ctx.js'); getSettings();
    assert.ok(!('state' in w.ctx.extensionSettings[EXT_ID]) && !('snapshots' in w.ctx.extensionSettings[EXT_ID]));
    assert.ok(w.saves > 0);
});
await t('uninitialised chat is inert', async () => {
    const w = newWorld(); assert.equal(store.getMeta(), null); assert.equal(store.isActive(), false);
    await runInterceptor([...w.ctx.chat], 'normal'); assert.ok(!w.prompts[KEY]?.value);
});

await t('greeting-only chat persists via full save and reloads from serialized server header', async () => {
    const w = newWorld({ chatLen: 1 });
    let disk = { integrity: 'chat-A' };
    w.ctx.characters = [{ name: 'Narrator', avatar: 'Narrator.png' }];
    w.ctx.characterId = 0;
    w.ctx.getRequestHeaders = () => ({});
    w.ctx.saveMetadata = async () => {}; // emulate a skipped/deferred metadata save
    w.ctx.saveChatConditional = async () => { disk = JSON.parse(JSON.stringify(w.ctx.chatMetadata)); };
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => [{ chat_metadata: disk }] });
    try {
        await seeded(w);
        w.ctx = { ...w.ctx, chatMetadata: JSON.parse(JSON.stringify(disk)) };
        store.bumpEpoch();
        assert.equal(store.getState().arcs[0].title, 'The Ember Throne');
        assert.equal(store.isActive(), true);
    } finally { globalThis.fetch = oldFetch; }
});
await t('metadata arriving after initial empty read is loaded', async () => {
    const w = newWorld(); await seeded(w);
    const saved = JSON.parse(JSON.stringify(w.ctx.chatMetadata[EXT_ID]));
    w.ctx.chatMetadata = { integrity: 'chat-A' };
    assert.equal(store.getMeta(), null);
    w.ctx.chatMetadata[EXT_ID] = saved;
    assert.equal(store.getState().arcs.length, 1);
});

console.log('injection');
await t('normal generation injects compact block; chat untouched; quiet clears it', async () => {
    const w = newWorld(); await seeded(w);
    const before = JSON.stringify(w.ctx.chat); const copy = w.ctx.chat.map(m => ({ ...m }));
    await runInterceptor(copy, 'normal');
    assert.match(w.prompts[KEY].value, /MAIN ARC: The Ember Throne/); assert.match(w.prompts[KEY].value, /\[\/STORY STATE\]/);
    assert.equal(JSON.stringify(w.ctx.chat), before, 'real chat must be untouched');
    assert.equal(getDebug().lastInjection.injected, true); assert.ok(getDebug().lastInjection.text.includes('Valmoor'));
    await runInterceptor(copy, 'quiet'); assert.equal(w.prompts[KEY].value, '');
});
await t('fallback path inserts one transient message into the interceptor copy only', async () => {
    const w = newWorld({ withExtPromptApi: false }); await seeded(w);
    const originals = w.ctx.chat.map(m => JSON.stringify(m)); const copy = [...w.ctx.chat];
    await runInterceptor(copy, 'normal');
    assert.equal(copy.length, w.ctx.chat.length + 1 - 0 === copy.length ? copy.length : -1);
    assert.equal(copy.filter(m => m.extra?.essentia_transient).length, 1);
    assert.deepEqual(w.ctx.chat.map(m => JSON.stringify(m)), originals);
});
await t('disabled per chat → nothing injected', async () => {
    const w = newWorld(); await seeded(w); await store.setConfig({ enabled: false });
    await runInterceptor([...w.ctx.chat], 'normal'); assert.ok(!w.prompts[KEY].value);
});

console.log('reconciliation');
await t('success: grounded update applied, snapshot taken, anchor set, newest reply excluded, schema sent', async () => {
    const w = newWorld(); const arcId = await seeded(w);
    w.scripted.push(prop({
        arc_updates: [{ arc_id: arcId, status: '', immediate_objective: 'Cross the river', summary: '', add_completed_beats: ['Left camp'], evidence: [5] }],
        heroine_updates: [{ id: '', name: 'Lyra', age: 22, stage: 'wary allies', summary: 'Joined the party', open_tension: '', status: '', evidence: [3] }],
        thread_updates: [{ id: '', title: 'Missing caravan', summary: 'Merchants vanished', status: '', arc_id: arcId, resolution: '', evidence: [5] }],
        arc_updates_extra_ignored: 1,
    }));
    const snapsBefore = store.getMeta().snapshots.length;
    const r = await R.runReconcile({ manual: false });
    assert.equal(r.status, 'ok', r.message);
    const s = store.getState();
    assert.equal(s.arcs[0].immediate_objective, 'Cross the river'); assert.equal(s.arcs.length, 1, 'no arcs created');
    assert.equal(s.heroines[0].dragon_declared, ''); assert.equal(s.threads[0].origin, 'auto');
    assert.equal(s.covered.index, 6, 'newest AI reply (#7) must be excluded while it can still be swiped');
    assert.equal(store.getMeta().snapshots.length, snapsBefore + 1);
    assert.ok(w.quietCalls[0].jsonSchema?.value, 'portable schema sent on Chat Completion');
    assert.equal(w.quietCalls[0].jsonSchema.strict, false);
    assert.equal(getDebug().lastReconcile.status, 'ok');
    assert.equal(store.getMeta().last_result.status, 'ok');
});
await t('auto trigger honours interval', async () => {
    const w = newWorld(); await seeded(w); w.scripted.push(prop({ no_change: true }));
    await store.setConfig({ interval: 10 }); await R.maybeAutoReconcile('t'); assert.equal(w.quietCalls.length, 0);
    await store.setConfig({ interval: 3 }); await R.maybeAutoReconcile('t'); assert.equal(w.quietCalls.length, 1);
    // no-op result advances the examined pointer (no snapshot spam, no repeat)
    assert.equal(store.getMeta().examined.index, 6); await R.maybeAutoReconcile('t'); assert.equal(w.quietCalls.length, 1);
});
await t('malformed / invalid output keeps previous state and reports error', async () => {
    const w = newWorld(); await seeded(w); const rev = store.getState().revision;
    for (const bad of ['totally not json', '{}', '{"schema_version":1,"arc_updates":"x"}', prop({ schema_version: 5 })]) {
        w.scripted.push(bad); toasts.length = 0;
        const r = await R.runReconcile({ manual: true });
        assert.equal(r.status, 'error', bad); assert.equal(store.getState().revision, rev);
        assert.ok(toasts.some(x => x.level === 'error'));
    }
    assert.equal(store.getMeta().last_result.status, 'error');
    assert.equal(getDebug().lastReconcile.status, 'error');
});
await t('API error keeps state, does not throw', async () => {
    const w = newWorld(); await seeded(w); const rev = store.getState().revision;
    w.scripted.push(() => { throw new Error('429 rate limited'); });
    const r = await R.runReconcile({ manual: true }); assert.equal(r.status, 'error'); assert.match(r.message, /429/); assert.equal(store.getState().revision, rev);
});
await t('ungrounded items are dropped, not applied', async () => {
    const w = newWorld(); const arcId = await seeded(w);
    w.scripted.push(prop({
        arc_updates: [{ arc_id: 'arc_made_up', status: 'active', immediate_objective: 'Invented', summary: '', add_completed_beats: [], evidence: [5] }],
        continuity_updates: [{ id: '', kind: 'fact', text: 'Dragon decides to trust Lyra', source: '', status: '', resolution: '', evidence: [5] }, { id: '', kind: 'fact', text: 'A gate fell', source: '', status: '', resolution: '', evidence: [50] }],
    }));
    const r = await R.runReconcile({ manual: true });
    assert.equal(r.status, 'noop'); assert.equal(store.getState().continuity.length, 0); assert.equal(getDebug().lastReconcile.dropped.length, 3);
    void arcId;
});
await t('no schema on non-Chat-Completion APIs; raw method works', async () => {
    const w = newWorld({ mainApi: 'textgenerationwebui' }); await seeded(w);
    w.scripted.push(prop({ no_change: true })); await R.runReconcile({ manual: true });
    assert.equal(w.quietCalls[0].jsonSchema, null);
    const { getSettings } = await import('../src/ctx.js'); getSettings().reconcileMethod = 'raw';
    store.getMeta().examined = null; // allow re-examining the same window
    w.scripted.push(prop({ no_change: true })); await R.runReconcile({ manual: true });
    assert.ok(w.quietCalls[1].systemPrompt && w.quietCalls[1].prompt, 'raw method uses isolated prompt');
});
await t('chat switch during update discards the result', async () => {
    const w = newWorld(); const id = await seeded(w); const rev = store.getState().revision;
    w.scripted.push(() => { store.bumpEpoch(); return prop({ arc_updates: [{ arc_id: id, status: '', immediate_objective: 'X', summary: '', add_completed_beats: [], evidence: [5] }] }); });
    const r = await R.runReconcile({ manual: true }); assert.equal(r.status, 'discarded'); assert.equal(store.getState().revision, rev);
});
await t('message edited/deleted during update discards the result', async () => {
    const w = newWorld(); const id = await seeded(w); const rev = store.getState().revision;
    w.scripted.push(() => { w.ctx.chat[5].mes = 'edited meanwhile'; return prop({ arc_updates: [{ arc_id: id, status: '', immediate_objective: 'X', summary: '', add_completed_beats: [], evidence: [5] }] }); });
    const r = await R.runReconcile({ manual: true }); assert.equal(r.status, 'discarded'); assert.equal(store.getState().revision, rev);
});

console.log('swipes, deletes, edits');
async function reconciledWorld() {
    const w = newWorld(); const id = await seeded(w);
    w.scripted.push(prop({ arc_updates: [{ arc_id: id, status: '', immediate_objective: 'Cross the river', summary: '', add_completed_beats: [], evidence: [5] }] }));
    assert.equal((await R.runReconcile({ manual: false })).status, 'ok'); return { w, id };
}
await t('editing the anchor message rolls state back to the matching snapshot', async () => {
    const { w } = await reconciledWorld();
    w.ctx.chat[6].mes = 'rewritten'; const r = await store.verifyConsistency();
    assert.equal(r.status, 'rolled_back'); assert.equal(store.getState().arcs[0].immediate_objective, 'Reach Valmoor');
    assert.ok(store.getMeta().snapshots.some(s => s.discarded && s.state.arcs[0].immediate_objective === 'Cross the river'), 'discarded state stays recoverable');
});
await t('deleting messages rolls back; deleting only the newest reply does not', async () => {
    let { w } = await reconciledWorld();
    w.ctx.chat.pop(); assert.equal((await store.verifyConsistency()).status, 'ok');
    w.ctx.chat.splice(2, 1); assert.equal((await store.verifyConsistency()).status, 'rolled_back');
});
await t('swipe/regenerate of newest reply: interceptor does not inject state derived from it', async () => {
    const w = newWorld(); const id = await seeded(w);
    const { runReconcile } = R; w.scripted.push(prop({ arc_updates: [{ arc_id: id, status: '', immediate_objective: 'From latest', summary: '', add_completed_beats: [], evidence: [7] }] }));
    assert.equal((await runReconcile({ manual: true })).status, 'ok'); // manual covers #7
    assert.equal(store.getState().covered.index, 7);
    await runInterceptor(w.ctx.chat.slice(0, -1), 'swipe');
    assert.ok(!w.prompts[KEY].value.includes('From latest'), 'must roll back before injecting');
    assert.equal(store.getState().covered.index, -1);
});
await t('restore snapshot is undoable', async () => {
    const { w } = await reconciledWorld(); void w;
    const snap = store.getMeta().snapshots.find(s => s.label.startsWith('Before: Reconcile'));
    await A.restoreSnapshot(snap.id); assert.equal(store.getState().arcs[0].immediate_objective, 'Reach Valmoor');
    const undo = store.getMeta().snapshots.filter(s => s.label === 'Before restore').pop();
    await A.restoreSnapshot(undo.id); assert.equal(store.getState().arcs[0].immediate_objective, 'Cross the river');
});

console.log('manual controls, import/export, migration');
await t('manual edits are validated; invalid edit changes nothing', async () => {
    const w = newWorld(); const id = await seeded(w); void w;
    const rev = store.getState().revision;
    await assert.rejects(() => A.updateArc(id, { status: 'exploded' }), store.StateValidationError);
    await assert.rejects(() => A.editSection('threads', '[{"title":5}]'));
    await assert.rejects(() => A.applyEditorText('{bad json'));
    assert.equal(store.getState().revision, rev);
});
await t('resolve thread, archive arc (clears main), restore arc', async () => {
    const w = newWorld(); const id = await seeded(w); void w;
    await A.addThread({ title: 'Missing caravan', summary: 's' });
    const tid = store.getState().threads[0].id; await A.resolveThread(tid, 'found'); assert.equal(store.getState().threads[0].status, 'resolved');
    await A.archiveArc(id); assert.equal(store.getState().main_arc_id, null); assert.equal(store.getState().arcs[0].status, 'archived');
    await A.unarchiveArc(id); assert.equal(store.getState().arcs[0].status, 'paused');
});
await t('export → import round trip', async () => {
    const w = newWorld(); await seeded(w); const exp = A.buildExport();
    const w2 = newWorld(); await store.initMeta();
    const r = await A.importFromText(JSON.stringify(exp)); assert.ok(['ok', 'rolled_back', 'flagged'].includes(r.consistency));
    assert.equal(store.getState().series_bible.title, 'Essentia'); void w; void w2;
});
await t('import of garbage / newer schema is rejected without changes', async () => {
    const w = newWorld(); await seeded(w); const rev = store.getState().revision; void w;
    await assert.rejects(() => A.importFromText('nope'));
    await assert.rejects(() => A.importFromText(JSON.stringify({ state: { schema_version: 9 } })));
    assert.equal(store.getState().revision, rev);
});
await t('legacy unversioned metadata is migrated on load; unreadable data is left untouched', async () => {
    const w = newWorld();
    w.ctx.chatMetadata[EXT_ID] = { state: { objective: 'Win', main_arc: { title: 'Legacy' }, harem: [{ name: 'Lyra', state: 'friends' }] } };
    const m = store.getMeta(); assert.equal(m.state.arcs[0].title, 'Legacy'); assert.equal(m.state.heroines[0].stage, 'friends'); assert.equal(m.v, 1);
    const w2 = newWorld(); const bad = { state: { schema_version: 42 } }; w2.ctx.chatMetadata[EXT_ID] = bad;
    assert.equal(store.getMeta(), null); assert.ok(store.getLoadError()); assert.deepEqual(w2.ctx.chatMetadata[EXT_ID], bad);
});

console.log('branches');
await t('branch starts empty; parent state untouched; import adopts the snapshot matching the branch point', async () => {
    const { w, id } = await (async () => { const r = await reconciledWorld(); return { w: r.w, id: r.id }; })(); void id;
    const parentMeta = w.ctx.chatMetadata; const parentSnapshot = JSON.stringify(parentMeta[EXT_ID].state);
    const envelope = structuredClone(parentMeta[EXT_ID]);
    // user creates a branch at message #4: ST gives fresh metadata and a truncated chat
    w.ctx.chatMetadata = { main_chat: 'parent', integrity: 'chat-B' }; w.ctx.chat = w.ctx.chat.slice(0, 5); store.bumpEpoch();
    assert.equal(store.getMeta(), null, 'no state leaks into the branch');
    await runInterceptor([...w.ctx.chat], 'normal'); assert.ok(!w.prompts[KEY].value);
    const r = await store.importEnvelope(envelope, { adoptSnapshots: true, label: 'Import from parent chat' });
    assert.equal(r.consistency, 'rolled_back');
    assert.equal(store.getState().arcs[0].immediate_objective, 'Reach Valmoor', 'state as of the branch point, not the parent’s newer state');
    assert.equal(JSON.stringify(parentMeta[EXT_ID].state), parentSnapshot, 'parent chat metadata unchanged');
    // branch edits don't leak back
    await A.setCurrentSituation('branch-only'); assert.notEqual(parentMeta[EXT_ID].state.current_situation, 'branch-only');
});
await t('copied metadata (owner mismatch) is flagged and verified', async () => {
    const { w } = await reconciledWorld();
    const copied = structuredClone(w.ctx.chatMetadata); copied.integrity = 'chat-C';
    w.ctx.chatMetadata = copied; w.ctx.chat = w.ctx.chat.slice(0, 4);
    const m = store.getMeta(); assert.equal(m.owner, 'chat-C'); assert.equal(m.needs_review, true);
    assert.equal((await store.verifyConsistency()).status, 'rolled_back');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
