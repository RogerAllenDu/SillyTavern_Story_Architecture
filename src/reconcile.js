/**
 * reconcile.js — scheduling and execution of background state reconciliation.
 *
 * Flow:  chat events → scheduleAutoReconcile → planWindow → quiet/raw generation (JSON, optional schema)
 *        → parse → validateProposal (grounding, agency guard) → applyProposal → validateState → commit.
 * Any failure keeps the previous state untouched and records the error (toast + debug panel).
 *
 * The model proposes; this module decides. It does not author narrative and never creates arcs/quests/events.
 */
import { getCtx, getSettings, toast } from './ctx.js';
import { getMeta, getState, getEpoch, chatKey, handledIndex, makeAnchor, commit, setExamined, setLastResult, getInterval, autoReconcileOn, verifyConsistency, emitChange } from './store.js';
import { buildProposalJsonSchema, validateState } from './schema.js';
import { parseModelJson, validateProposal, applyProposal } from './proposal.js';
import { clip, fingerprintMessage, nowIso } from './util.js';
import { recordReconcile, dbgLog } from './debug.js';
import { supportsNovelMode, isContinueCommand } from './novel-mode.js';

// ───────────────────────────── runtime flags ─────────────────────────────
let inFlight = false;
let mainGenerating = false;
let mainStamp = 0;
let pendingAfterGen = false;
let timer = null;
/** After a failure, wait this many pending AI replies before auto-retrying (avoids hammering the API). */
let retryAfterPending = 0;
let retryChat = '';

export const isReconciling = () => inFlight;
const isMainGenerating = () => mainGenerating && Date.now() - mainStamp < 10 * 60 * 1000;

export function onGenerationStarted(type, _params, dryRun) {
    if (dryRun || type === 'quiet') return;
    mainGenerating = true; mainStamp = Date.now();
}
export function onGenerationEnded() {
    if (inFlight && !mainGenerating) return; // that was our own quiet generation ending
    mainGenerating = false;
    if (pendingAfterGen) { pendingAfterGen = false; scheduleAutoReconcile('after-generation', 800); }
}
export function resetRuntime() {
    clearTimeout(timer); timer = null; pendingAfterGen = false; mainGenerating = false; retryAfterPending = 0; retryChat = '';
}

// ───────────────────────────── window planning ─────────────────────────────
/**
 * Decide which messages to reconcile.
 * - `settleLatestReply` (auto runs): the newest AI reply is excluded; it may still be swiped/regenerated, and the
 *   model sees it in the chat anyway. The state therefore lags by at most one reply.
 * - Window is capped to `windowMaxMessages`; older unreconciled events are reported, never silently invented.
 */
export function planWindow({ manual }) {
    const meta = getMeta();
    const chat = getCtx().chat ?? [];
    const settings = getSettings();
    if (!meta) return { ok: false, reason: 'no state' };

    let end = chat.length - 1;
    while (end >= 0 && chat[end].is_system) end--;
    if (!manual && settings.settleLatestReply && end >= 0 && !chat[end].is_user) end--;
    if (end < 0) return { ok: false, reason: 'no messages' };

    const handled = handledIndex(meta, chat);
    const startUncapped = handled + 1;
    const start = Math.max(startUncapped, end - Math.max(2, settings.windowMaxMessages | 0) + 1, 0);
    const indices = [];
    let aiPending = 0;
    for (let i = startUncapped; i <= end; i++) {
        const m = chat[i];
        if (m && !m.is_system && typeof m.mes === 'string' && m.mes.trim() && !m.is_user) aiPending++;
    }
    for (let i = start; i <= end; i++) {
        const m = chat[i];
        if (m && !m.is_system && typeof m.mes === 'string' && m.mes.trim()) indices.push(i);
    }
    if (!indices.length) return { ok: false, reason: 'nothing new' };
    return { ok: true, start, end, indices, aiPending, capped: startUncapped < start };
}

// ───────────────────────────── scheduling ─────────────────────────────
export function scheduleAutoReconcile(reason, delay = 1500) {
    clearTimeout(timer);
    const myEpoch = getEpoch();
    timer = setTimeout(() => {
        if (myEpoch !== getEpoch()) return;
        maybeAutoReconcile(reason).catch(e => dbgLog('error', 'auto reconcile crashed', String(e)));
    }, delay);
}

export async function maybeAutoReconcile(reason) {
    if (!autoReconcileOn() || inFlight) return;
    if (isMainGenerating()) { pendingAfterGen = true; return; }
    const plan = planWindow({ manual: false });
    if (!plan.ok) return;
    const key = chatKey();
    if (retryChat !== key) { retryChat = key; retryAfterPending = 0; }
    if (plan.aiPending < getInterval() || plan.aiPending < retryAfterPending) return;
    dbgLog('info', `Auto-reconcile (${reason}): ${plan.aiPending} AI replies pending.`);
    await runReconcile({ manual: false });
}

// ───────────────────────────── prompt construction ─────────────────────────────
function compactStateForModel(state) {
    const live = (arr, bad) => arr.filter(x => !bad.includes(x.status));
    return {
        protagonist: state.series_bible.protagonist_name,
        series: { title: state.series_bible.title, objective: state.series_bible.series_objective },
        current_situation: state.current_situation,
        main_arc_id: state.main_arc_id,
        arcs: live(state.arcs, ['archived', 'resolved']).map(a => ({ id: a.id, title: a.title, status: a.status, immediate_objective: a.immediate_objective, summary: a.summary })),
        threads: live(state.threads, ['resolved']).map(t => ({ id: t.id, title: t.title, status: t.status, summary: t.summary })),
        character_arcs: live(state.character_arcs, ['archived']).map(c => ({ id: c.id, name: c.name, status: c.status, current_state: c.current_state })),
        heroines: live(state.heroines, ['archived']).map(h => ({ id: h.id, name: h.name, age: h.age, status: h.status, stage: h.stage, summary: h.summary, open_tension: h.open_tension })),
        factions: live(state.factions, ['archived']).map(f => ({ id: f.id, name: f.name, status: f.status, goal: f.goal, stance: f.stance })),
        progression: { rank: state.progression.rank, summary: state.progression.summary },
        continuity: state.continuity.filter(e => e.status === 'active').slice(-60).map(e => ({ id: e.id, kind: e.kind, text: e.text, source: e.source })),
    };
}

export function emptyProposalTemplate() {
    return JSON.stringify({
        schema_version: 1, no_change: true, changes_summary: '', current_situation: '', main_arc_id: '',
        arc_updates: [{ arc_id: '', status: '', immediate_objective: '', summary: '', add_completed_beats: [], evidence: [] }],
        thread_updates: [{ id: '', title: '', summary: '', status: '', arc_id: '', resolution: '', evidence: [] }],
        character_arc_updates: [{ id: '', name: '', role: '', summary: '', current_state: '', status: '', evidence: [] }],
        heroine_updates: [{ id: '', name: '', age: 0, stage: '', summary: '', open_tension: '', status: '', evidence: [] }],
        progression_update: { rank: '', summary: '', add_abilities: [], add_milestones: [], evidence: [] },
        faction_updates: [{ id: '', name: '', goal: '', stance: '', status: '', evidence: [] }],
        continuity_updates: [{ id: '', kind: '', text: '', source: '', status: '', resolution: '', evidence: [] }],
    });
}

export function buildReconcilePrompt({ state, chat, indices, messageCharCap }) {
    const P = state.series_bible.protagonist_name || 'Dragon';
    const instruction = [
        'You are a continuity clerk for an ongoing fantasy novel. You are NOT the author and you write no story content.',
        'TASK: compare CURRENT STATE with TRANSCRIPT and output ONLY a JSON object of evidence-backed updates to the state.',
        '',
        'RULES',
        '1. Record only what the transcript explicitly shows. Do not infer, predict, embellish or fill gaps.',
        supportsNovelMode(state)
            ? `2. ${P} is directly controlled by the player except when they request delegated novel continuation. Record ordinary actions and dialogue explicitly shown in the resulting assistant prose, and player-authored events, without inventing anything. Never infer thoughts, feelings, intentions, consent or relationship decisions. A continuation command is not an in-world act. Heroine entries describe the heroine's side and visibly established facts only.`
            : `2. ${P} is controlled by the player. NEVER record ${P}'s thoughts, feelings, intentions, choices, consent or relationship decisions, and never invent his actions or speech. Heroine entries describe the heroine's side and what visibly happened on the page only.`,
        '3. Do NOT create arcs, quests, objectives, encounters or future events, and do not suggest what should happen next. Update EXISTING arcs via arc_updates. A predeclared planned arc may be activated only when the transcript clearly shows it has become the central focus; in that case mark it active and set main_arc_id to that existing id. Do not change main_arc_id based on outline alone. Never create a new arc. Add threads, characters or facts only when they visibly appear in the transcript.',
        '4. Heroine safety: add a character to heroine_updates only if the transcript explicitly establishes that she is an adult aged 18 or older. Include that exact age. Unknown age, ambiguous age, and anyone under 18 must never be entered as a heroine; keep them only as ordinary characters/character arcs. Never infer age from appearance or behavior.',
        '5. Keep epistemic status honest. Continuity kinds: "fact" = established on the page as true; "rumor" = unconfirmed talk; "npc_claim" = one character\'s assertion (name them in "source"); "theory" = speculation; "mystery" = an open question the text raised. Never record a rumor, claim or theory as fact. Promote an entry to fact only if the transcript confirms it.',
        '6. Every item needs "evidence": the [#n] message numbers it rests on. Items without valid evidence are discarded.',
        '7. Use "" and [] for "no change". Reuse existing ids. Use id "" only for something new that the transcript introduced. Keep text terse (one clause). For main_arc_id, use an existing arc id only when switching to an evidenced active arc; otherwise use "".',
        '8. Keep the arc objective and stakes distinct from the latest conversation. Preserve the arc\'s enduring purpose; do not reduce it to talking to an NPC or negotiating a price. Only change immediate_objective if the transcript shows a materially new actionable step toward the arc or a player-directed alternative. Record a local exchange in completed beats/current situation instead. For V4 manual arcs leave summary blank: their original spine is fixed; progress belongs in completed beats and current situation. Do not resolve an arc merely because a scene ended.',
        '9. Record actual resource changes and known balance in progression and continuity. When updating progression.summary, preserve the latest known cash balance, assets and acquired abilities unless evidence changes them; retain the distinction between starting and current balance. Do not overwrite the entire resource record with a single recent event. Distinguish a request to be paid, a proposed price, a promise, and a payment actually made. Never invent cash; if transcript conflicts with prior resources, mark the contradiction for correction rather than asserting an impossible purchase. Preserve actual dates, independent character goals, deadlines, actions and consequences. If nothing structural changed, return no_change=true with all other fields empty.',
        'OUTPUT: one JSON object, nothing else (no prose, no code fences). schema_version must be 1.',
        `TEMPLATE (empty): ${emptyProposalTemplate()}`,
    ].join('\n');

    const transcript = indices.map(i => {
        const m = chat[i];
        return `[#${i}] ${m.name}${m.is_user ? ' (player)' : ''}: ${m.is_user && supportsNovelMode(state) && isContinueCommand(m.mes) ? '(out-of-world continuation command; not an event)' : clip(String(m.mes).trim(), messageCharCap)}`;
    }).join('\n\n');

    const payload = [
        '=== CURRENT STATE (JSON) ===', JSON.stringify(compactStateForModel(state)),
        '', `=== TRANSCRIPT (messages #${indices[0]}–#${indices[indices.length - 1]}) ===`, transcript,
        '', '=== END ===', 'Return the JSON update object now.',
    ].join('\n');
    return { instruction, payload };
}

/** Decide whether/which JSON Schema to send. Structured output is Chat Completion only (per ST docs). */
export function chooseSchema(settings, mainApi) {
    if (settings.schemaMode === 'off') return { schema: null, used: 'none' };
    if (mainApi !== 'openai') return { schema: null, used: 'none (not Chat Completion)' };
    const strict = settings.schemaMode === 'strict';
    return { schema: buildProposalJsonSchema({ strict }), used: strict ? 'strict' : 'portable' };
}

function withTimeout(promise, ms, label) {
    let t;
    return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms); })])
        .finally(() => clearTimeout(t));
}

// ───────────────────────────── the reconcile run ─────────────────────────────
/**
 * @param {{manual?:boolean}} opts
 * @returns {Promise<{status:'ok'|'noop'|'error'|'discarded'|'skipped', message:string}>}
 */
export async function runReconcile({ manual = false } = {}) {
    if (inFlight) { if (manual) toast('info', 'A state update is already running.'); return { status: 'skipped', message: 'busy' }; }
    const meta = getMeta();
    if (!meta) { if (manual) toast('warning', 'Initialise Story State for this chat first.'); return { status: 'skipped', message: 'no state' }; }

    inFlight = true; emitChange();
    const settings = getSettings();
    const ctx = getCtx();
    const myEpoch = getEpoch();
    const key = chatKey(ctx);
    const rec = { status: 'running', manual, method: settings.reconcileMethod, started: nowIso(), errors: [], warnings: [], dropped: [], changes: [] };
    let plan;
    try {
        await verifyConsistency();
        plan = planWindow({ manual });
        if (!plan.ok) {
            const msg = plan.reason === 'nothing new' ? 'Nothing new to reconcile.' : `Skipped: ${plan.reason}.`;
            recordReconcile({ ...rec, status: 'skipped', message: msg });
            if (manual) toast('info', msg);
            return { status: 'skipped', message: msg };
        }
        const chat = ctx.chat;
        const state = getState();
        const stateRevision = state.revision;
        const fps = new Map(plan.indices.map(i => [i, fingerprintMessage(chat[i])]));
        rec.window = { start: plan.start, end: plan.end, messages: plan.indices.length, capped: plan.capped };
        if (plan.capped) rec.warnings.push(`Window capped to ${settings.windowMaxMessages} messages; older unreconciled events were not examined.`);

        const { instruction, payload } = buildReconcilePrompt({ state, chat, indices: plan.indices, messageCharCap: settings.messageCharCap });
        const { schema, used } = chooseSchema(settings, ctx.mainApi);
        rec.schema = used;
        rec.promptChars = instruction.length + payload.length;
        rec.prompt = `${instruction}\n\n${payload}`;
        const responseLength = Math.max(300, Number(settings.responseLength) || 1800);

        let raw;
        const t0 = Date.now();
        if (settings.reconcileMethod === 'raw') {
            raw = await withTimeout(ctx.generateRaw({ systemPrompt: instruction, prompt: payload, jsonSchema: schema, responseLength }), 240000, 'State update');
        } else {
            raw = await withTimeout(ctx.generateQuietPrompt({ quietPrompt: `${instruction}\n\n${payload}`, jsonSchema: schema, responseLength, skipWIAN: true }), 240000, 'State update');
        }
        rec.ms = Date.now() - t0;
        rec.raw = typeof raw === 'string' ? raw : JSON.stringify(raw);

        // ── staleness: did the user switch chats / swipe / edit / delete while we waited? ──
        const liveChat = getCtx().chat ?? [];
        if (myEpoch !== getEpoch() || key !== chatKey()) throw Object.assign(new Error('Chat changed during the update; result discarded.'), { discard: true });
        if (getState()?.revision !== stateRevision) throw Object.assign(new Error('Story State changed during the update; result discarded.'), { discard: true });
        for (const [i, fp] of fps) if (fingerprintMessage(liveChat[i]) !== fp) throw Object.assign(new Error('Messages changed during the update; result discarded.'), { discard: true });

        // ── parse → validate → apply → validate whole state ──
        const parsed = parseModelJson(raw);
        if (!parsed.ok) throw new Error(parsed.error);
        rec.parsed = parsed.value;
        const v = validateProposal(parsed.value, { state, windowIndices: new Set(plan.indices), protagonist: state.series_bible.protagonist_name, agencyGuard: settings.agencyGuard });
        rec.warnings.push(...v.warnings); rec.dropped = v.dropped;
        if (!v.ok) throw new Error(`Invalid update: ${v.errors.slice(0, 3).join('; ')}`);

        const applied = applyProposal(state, v.proposal);
        rec.warnings.push(...applied.warnings); rec.changes = applied.changes;
        const anchor = makeAnchor(liveChat, plan.end);

        if (!applied.changes.length) {
            const lr = { time: nowIso(), status: 'noop', method: settings.reconcileMethod, window: [plan.start, plan.end], changes: 0, dropped: v.dropped.length, summary: clip(v.proposal.changes_summary || 'No structural changes.', 160) };
            await setExamined(anchor, lr);
            rec.status = 'noop'; rec.message = lr.summary; recordReconcile(rec);
            retryAfterPending = 0;
            if (manual) toast('info', v.dropped.length ? `No changes applied (${v.dropped.length} proposed item(s) failed grounding checks).` : 'No structural changes found.');
            return { status: 'noop', message: lr.summary };
        }

        const next = applied.state;
        next.covered = anchor;
        const check = validateState(next);
        if (!check.ok) throw new Error(`Merged state failed validation: ${check.errors.slice(0, 3).join('; ')}`);
        rec.warnings.push(...check.warnings);

        const lr = { time: nowIso(), status: 'ok', method: settings.reconcileMethod, window: [plan.start, plan.end], changes: applied.changes.length, dropped: v.dropped.length, summary: clip(v.proposal.changes_summary || `${applied.changes.length} change(s)`, 160) };
        getMeta().last_result = lr; // persisted together with the commit below
        await commit(check.state, { label: `Reconcile #${plan.start}–#${plan.end}`, reason: manual ? 'manual-reconcile' : 'auto-reconcile' });
        rec.status = 'ok'; rec.message = lr.summary; recordReconcile(rec);
        retryAfterPending = 0;
        if (manual) toast('success', `Story State updated: ${applied.changes.length} change(s).`);
        return { status: 'ok', message: lr.summary };
    } catch (e) {
        const discard = e?.discard === true;
        rec.status = discard ? 'discarded' : 'error';
        rec.message = String(e?.message ?? e);
        rec.errors.push(rec.message);
        recordReconcile(rec);
        dbgLog(discard ? 'warn' : 'error', `Reconcile ${rec.status}: ${rec.message}`);
        if (!discard) {
            retryChat = key;
            retryAfterPending = (plan?.aiPending ?? 0) + getInterval();
            try { await setLastResult({ time: nowIso(), status: 'error', method: settings.reconcileMethod, window: plan ? [plan.start, plan.end] : null, changes: 0, dropped: 0, summary: clip(rec.message, 200) }); } catch { /* ignore */ }
            toast('error', `State update failed — check persistence status; previous state kept unless a save failed. ${clip(rec.message, 220)}`);
        } else if (manual) toast('warning', rec.message);
        return { status: rec.status, message: rec.message };
    } finally {
        inFlight = false; emitChange();
    }
}
