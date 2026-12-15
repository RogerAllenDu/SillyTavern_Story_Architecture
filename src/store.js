/**
 * store.js — per-chat persistence, snapshots, rollback and consistency checking.
 *
 * ALL story state lives in `chatMetadata[EXT_ID]` of the CURRENT chat:
 *   { v, owner, config:{enabled,autoReconcile,interval}, state, snapshots[], last_result, needs_review }
 * Global extension settings hold UI preferences only.
 *
 * Isolation between chats/branches:
 *  - ST creates branches/checkpoints with fresh metadata ({main_chat, integrity}); our state is therefore
 *    NOT copied into a branch (verified against public/scripts/bookmarks.js). A branch starts uninitialised
 *    and may import the parent's state (+snapshots) explicitly.
 *  - If metadata ever IS copied (e.g. "convert to group chat"), `owner` (the chat's `integrity` id) no longer
 *    matches; we re-stamp ownership and verify the state against this chat's messages.
 *  - Every state carries a coverage anchor (index + hashes of the last reconciled message). If messages were
 *    deleted/edited/swiped so that the anchor no longer matches, we automatically restore the newest
 *    snapshot that still matches, so the injected state never describes events that are no longer in the chat.
 */
import { EXT_ID, META_VERSION } from './constants.js';
import { getCtx, getSettings, toast } from './ctx.js';
import { createEmptyState, validateState } from './schema.js';
import { migrateMeta } from './migrate.js';
import { clone, uid, nowIso, fingerprintMessage, plural } from './util.js';
import { dbgLog } from './debug.js';

// ───────────────────────────── change notification ─────────────────────────────
const listeners = new Set();
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emitChange() { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } }
export { emitChange };

/** Incremented on every chat switch; async work compares it to discard stale results. */
let epoch = 0;
export const getEpoch = () => epoch;
export const bumpEpoch = () => ++epoch;

// ───────────────────────────── identity ─────────────────────────────
export function ownerId(ctx = getCtx()) {
    return String(ctx.chatMetadata?.integrity || ctx.getCurrentChatId?.() || '');
}
export function chatKey(ctx = getCtx()) {
    return `${ownerId(ctx)}|${ctx.getCurrentChatId?.() ?? ''}`;
}

// ───────────────────────────── load / migrate ─────────────────────────────
const verified = new WeakMap(); // chatMetadata objects already migrated/ownership-checked
let loadError = null;
export const getLoadError = () => loadError;

function ensureLoaded(ctx) {
    const cm = ctx.chatMetadata;
    if (!cm || (verified.has(cm) && verified.get(cm) === cm[EXT_ID])) return;
    verified.set(cm, cm[EXT_ID]);
    loadError = null;
    const raw = cm[EXT_ID];
    if (!raw) return;
    const { meta, notes } = migrateMeta(raw);
    if (!meta) {
        loadError = notes.join(' ');
        dbgLog('error', 'Stored story state could not be read; left untouched.', notes);
        toast('error', `Stored Story State could not be read and was left untouched. ${notes[0] ?? ''}`);
        return;
    }
    let changed = notes.some(n => n.startsWith('Migrated') || n.startsWith('Dropped')) || raw.v !== META_VERSION;
    const me = ownerId(ctx);
    if (meta.owner && meta.owner !== me) {
        dbgLog('info', `Ownership changed (${meta.owner} → ${me}); treating as a copied/forked chat.`);
        meta.needs_review = true;
        meta.owner = me; // re-stamp: this chat now owns its (copied) state
        toast('info', 'This chat carries Story State copied from another chat. It will be verified against this chat’s messages.');
        changed = true;
    }
    if (!meta.owner) { meta.owner = me; changed = true; }
    cm[EXT_ID] = meta;
    verified.set(cm, meta);
    if (notes.length) dbgLog('info', 'Meta migration notes', notes);
    if (changed) persist(ctx);
}

/** Current chat's metadata envelope, or null when the chat has not been initialised. */
export function getMeta() {
    const ctx = getCtx();
    ensureLoaded(ctx);
    return loadError ? null : (ctx.chatMetadata?.[EXT_ID] ?? null);
}
export const hasMeta = () => !!getMeta();
export const getState = () => getMeta()?.state ?? null;

export function isActive() {
    const meta = getMeta();
    return !!(getSettings().masterEnabled && meta && meta.config.enabled !== false);
}
export const getInterval = () => getMeta()?.config.interval ?? getSettings().interval;
export const autoReconcileOn = () => isActive() && getMeta().config.autoReconcile !== false;

/** Create an empty Story State in this chat (explicit opt-in per chat). */
export async function initMeta(protagonistName = 'Dragon') {
    const ctx = getCtx();
    ensureLoaded(ctx);
    if (loadError) throw new Error(`Stored state is unreadable: ${loadError}`);
    if (ctx.chatMetadata[EXT_ID]) return ctx.chatMetadata[EXT_ID];
    ctx.chatMetadata[EXT_ID] = {
        v: META_VERSION, owner: ownerId(ctx),
        config: { enabled: true, autoReconcile: true, interval: null },
        state: createEmptyState(protagonistName), snapshots: [], last_result: null, needs_review: false, examined: null,
    };
    await persist(ctx);
    emitChange();
    return ctx.chatMetadata[EXT_ID];
}

// Read back the server's chat header rather than trusting a possibly debounced save.
async function readSavedEnvelope(ctx) {
    const id = ctx.getCurrentChatId?.();
    const ch = ctx.characters?.[ctx.characterId];
    if (!id || !ctx.getRequestHeaders || (!ctx.groupId && !ch)) return undefined;
    const url = ctx.groupId ? '/api/chats/group/get' : '/api/chats/get';
    const body = ctx.groupId ? { id } : {
        ch_name: ch.name, avatar_url: ch.avatar, file_name: String(id).replace(/\.jsonl$/, ''),
    };
    const res = await fetch(url, { method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-store', body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Chat readback failed (${res.status})`);
    const data = await res.json();
    return Array.isArray(data) ? (data[0]?.chat_metadata?.[EXT_ID] ?? null) : null;
}

export async function persist(ctx = getCtx()) {
    const key = chatKey(ctx);
    const cm = ctx.chatMetadata;
    const expected = JSON.stringify(cm?.[EXT_ID]);
    const sameChat = () => chatKey(getCtx()) === key && getCtx().chatMetadata === cm;
    try {
        if (!sameChat()) throw new Error('Chat switched before save');
        await ctx.saveMetadata();
        // Some ST versions defer metadata saves or skip greeting-only chats.
        // Prefer the exposed full-chat save when available; never write a raw chat
        // file ourselves, since that could bypass ST's integrity protections.
        if (typeof ctx.saveChatConditional === 'function' && sameChat()) await ctx.saveChatConditional();
        else if (typeof ctx.saveChat === 'function' && sameChat()) await ctx.saveChat();
        for (const delay of [0, 350, 900, 1800]) {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            if (!sameChat()) throw new Error('Chat switched during save verification');
            if (JSON.stringify(cm[EXT_ID]) !== expected) return true; // newer save supersedes this one
            const saved = await readSavedEnvelope(ctx);
            if (saved === undefined) {
                dbgLog('warn', 'Server readback unavailable in this context; save not independently verified.');
                if (typeof document !== 'undefined') throw new Error('Chat identity or request headers unavailable for verification');
                return true; // headless test context
            }
            if (JSON.stringify(saved) === expected) {
                dbgLog('info', 'Story State verified in server chat file.');
                return true;
            }
        }
        throw new Error('Server chat header does not contain the saved Story State. Export the state before refreshing.');
    } catch (e) {
        console.error('[Essentia] saveMetadata failed', e);
        dbgLog('error', 'Story State persistence failed', String(e));
        toast('error', `Story State save could not be verified: ${e.message}. Export the state before refreshing.`);
        return false;
    }
}

export async function setConfig(patch) {
    const meta = getMeta(); if (!meta) return;
    Object.assign(meta.config, patch);
    await persist(); emitChange();
}
export async function setLastResult(summary) {
    const meta = getMeta(); if (!meta) return;
    meta.last_result = summary;
    await persist(); emitChange();
}
/** Remember that messages up to `anchor` were examined with no resulting change (no snapshot/revision bump). */
export async function setExamined(anchor, lastResult) {
    const meta = getMeta(); if (!meta) return;
    meta.examined = anchor && anchor.index >= 0 ? anchor : null;
    if (lastResult) meta.last_result = lastResult;
    await persist(); emitChange();
}
export async function setNeedsReview(flag) {
    const meta = getMeta(); if (!meta || meta.needs_review === flag) return;
    meta.needs_review = flag; await persist(); emitChange();
}

// ───────────────────────────── snapshots / commits ─────────────────────────────
function pushSnapshot(meta, label, reason, state, { discarded = false } = {}) {
    meta.snapshots.push({ id: uid('snap'), ts: nowIso(), label, reason, revision: state.revision, discarded, state: clone(state) });
    const max = Math.max(3, getSettings().maxSnapshots | 0);
    while (meta.snapshots.length > max) meta.snapshots.shift();
}

/** Replace the state (after the caller has already snapshotted what it wants to keep). */
async function replaceState(meta, next) {
    next.revision = (meta.state.revision ?? 0) + 1;
    next.updated_at = nowIso();
    meta.state = next;
    meta.examined = null; // any state replacement invalidates the "examined, unchanged" pointer
    const saved = await persist();
    emitChange();
    if (!saved) throw new Error("Story State is in memory but server persistence could not be verified. Export before refreshing.");
}

/**
 * Commit a new, already-validated state. The PREVIOUS state is snapshotted first so it can be restored.
 * @param {object} next validated state
 * @param {{label:string, reason:string}} info
 */
export async function commit(next, { label, reason }) {
    const meta = getMeta();
    if (!meta) throw new Error('This chat has no Story State yet.');
    pushSnapshot(meta, `Before: ${label}`, reason, meta.state);
    await replaceState(meta, next);
}

export class StateValidationError extends Error {
    constructor(errors) { super(`State validation failed: ${errors.slice(0, 4).join('; ')}`); this.errors = errors; }
}

/**
 * Apply a manual edit: clone → mutate → full validation → commit. Throws StateValidationError
 * (and changes nothing) if the result is invalid.
 */
export async function mutateState(label, reason, fn) {
    const meta = getMeta();
    if (!meta) throw new Error('This chat has no Story State yet.');
    const draft = clone(meta.state);
    const out = fn(draft) ?? draft;
    const res = validateState(out);
    if (!res.ok) throw new StateValidationError(res.errors);
    await commit(res.state, { label, reason });
    return res;
}

/** Restore a snapshot. The state being replaced is itself snapshotted, so a restore is undoable. */
export async function restoreSnapshot(snapId, { auto = false } = {}) {
    const meta = getMeta();
    const snap = meta?.snapshots.find(s => s.id === snapId);
    if (!snap) throw new Error('Snapshot not found.');
    const chat = getCtx().chat ?? [];
    const next = clone(snap.state);
    if (!auto && !anchorConsistent(next.covered, chat)) {
        // Deliberate restore of a state that doesn't match this chat: keep content, drop coverage claim.
        next.covered = { index: -1, hash: null, hash_prev: null };
    }
    pushSnapshot(meta, auto ? 'Discarded by automatic rollback' : 'Before restore', auto ? 'auto-rollback' : 'restore', meta.state, { discarded: auto });
    await replaceState(meta, next);
    return next;
}

export async function deleteSnapshot(snapId) {
    const meta = getMeta(); if (!meta) return;
    meta.snapshots = meta.snapshots.filter(s => s.id !== snapId);
    await persist(); emitChange();
}

// ───────────────────────────── consistency (deletes / edits / swipes / branches) ─────────────────────────────
export function makeAnchor(chat, index) {
    if (!(index >= 0) || !chat[index]) return { index: -1, hash: null, hash_prev: null };
    return { index, hash: fingerprintMessage(chat[index]), hash_prev: index > 0 ? fingerprintMessage(chat[index - 1]) : null };
}

/**
 * Does the coverage anchor still describe this chat?
 * @param {boolean} excludeLast treat the final message as "being regenerated" (swipe/regenerate)
 */
export function anchorConsistent(covered, chat, { excludeLast = false } = {}) {
    if (!covered || covered.index < 0) return true;
    const lastAllowed = excludeLast ? chat.length - 2 : chat.length - 1;
    if (covered.index > lastAllowed) return false;
    if (fingerprintMessage(chat[covered.index]) !== covered.hash) return false;
    if (covered.hash_prev != null && fingerprintMessage(chat[covered.index - 1]) !== covered.hash_prev) return false;
    return true;
}

/** Highest chat index already handled by reconciliation (content-bearing coverage or "examined, unchanged"). */
export function handledIndex(meta, chat) {
    let idx = meta.state.covered.index;
    const ex = meta.examined;
    if (ex && ex.index > idx && anchorConsistent(ex, chat)) idx = ex.index;
    return idx;
}

/**
 * Make sure the state does not describe messages that no longer exist/changed.
 * @returns {Promise<{status:'n/a'|'ok'|'rolled_back'|'flagged', snapshot?:object}>}
 */
export async function verifyConsistency({ excludeLast = false } = {}) {
    const meta = getMeta();
    if (!meta) return { status: 'n/a' };
    const chat = getCtx().chat ?? [];
    if (anchorConsistent(meta.state.covered, chat, { excludeLast })) return { status: 'ok' };

    const pick = [...meta.snapshots].reverse().find(s => !s.discarded && anchorConsistent(s.state.covered, chat, { excludeLast }));
    if (pick) {
        await restoreSnapshot(pick.id, { auto: true });
        dbgLog('warn', `Chat changed under the state anchor; rolled back to snapshot “${pick.label}”.`);
        toast('warning', `Chat changed (delete/edit/swipe). Story State was rolled back to “${pick.label}”. The discarded state is kept in Snapshots.`);
        return { status: 'rolled_back', snapshot: pick };
    }
    const next = clone(meta.state);
    next.covered = { index: -1, hash: null, hash_prev: null };
    pushSnapshot(meta, 'Before coverage reset', 'no-consistent-snapshot', meta.state, { discarded: true });
    meta.needs_review = true;
    await replaceState(meta, next);
    dbgLog('warn', 'No snapshot matches the chat; state kept, coverage reset, flagged for review.');
    toast('warning', 'The chat no longer matches the last reconciliation and no earlier snapshot fits. The state was kept as-is and flagged for review.');
    return { status: 'flagged' };
}

// ───────────────────────────── branches: import state from the parent chat ─────────────────────────────
/**
 * Fetch the parent chat's Essentia metadata using SillyTavern's own chat endpoints.
 * Used by "Import from parent chat" on branches/checkpoints (ST does not copy extension metadata into them).
 * @returns {Promise<object>} the raw parent envelope (state + snapshots); caller imports it.
 */
export async function fetchParentEnvelope() {
    const ctx = getCtx();
    const main = ctx.chatMetadata?.main_chat;
    if (!main) throw new Error('This chat is not a branch or checkpoint (no parent chat recorded).');
    let res;
    if (ctx.groupId) {
        res = await fetch('/api/chats/group/get', { method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify({ id: main }) });
    } else {
        const ch = ctx.characters?.[ctx.characterId];
        if (!ch) throw new Error('No character selected.');
        res = await fetch('/api/chats/get', {
            method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-cache',
            body: JSON.stringify({ ch_name: ch.name, file_name: String(main).replace(/\.jsonl$/, ''), avatar_url: ch.avatar }),
        });
    }
    if (!res.ok) throw new Error(`Parent chat request failed (${res.status}).`);
    const data = await res.json();
    const env = Array.isArray(data) ? data[0]?.chat_metadata?.[EXT_ID] : null;
    if (!env) throw new Error('The parent chat has no Essentia Story State.');
    return env;
}

/**
 * Import an envelope ({state, snapshots?}) into THIS chat. State is migrated + validated first.
 * With `adoptSnapshots`, the exporter's snapshot history replaces ours so verifyConsistency can pick
 * the snapshot that matches this chat's length (e.g. the branch point).
 */
export async function importEnvelope(rawEnvelope, { adoptSnapshots = true, label = 'Import' } = {}) {
    const ctx = getCtx();
    await initMeta();
    const meta = getMeta();
    const { meta: incoming, notes } = migrateMeta({ ...rawEnvelope, owner: meta.owner, config: meta.config });
    if (!incoming) throw new StateValidationError(notes);
    pushSnapshot(meta, `Before: ${label}`, 'import', meta.state);
    if (adoptSnapshots && incoming.snapshots.length) {
        for (const s of incoming.snapshots) { s.id = uid('snap'); meta.snapshots.push(s); }
        while (meta.snapshots.length > Math.max(3, getSettings().maxSnapshots | 0) * 2) meta.snapshots.shift();
    }
    await replaceState(meta, incoming.state);
    const v = await verifyConsistency();
    dbgLog('info', `${label}: imported (${plural(incoming.snapshots.length, 'snapshot')} offered); consistency: ${v.status}`, notes);
    return { notes, consistency: v.status };
}
