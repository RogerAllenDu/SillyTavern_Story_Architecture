/**
 * store.js — per-chat persistence, snapshots, rollback and consistency checking.
 *
 * Authoritative live state lives in `chatMetadata[EXT_ID]` of the CURRENT chat:
 *   { v, owner, config:{enabled,autoReconcile,interval}, state, snapshots[], last_result, needs_review }
 * A full browser journal and bounded current-state account recovery mirror are keyed to the exact chat file.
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
import { identity, recover, journal, setStatus, getStatus, sameJson } from './durability.js';
export const getPersistenceStatus = () => getStatus(getCtx());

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
    return identity(ctx)?.key || `${ownerId(ctx)}|${ctx.getCurrentChatId?.() ?? ''}`;
}

// ───────────────────────────── load / migrate ─────────────────────────────
const verified = new WeakMap(); // chatMetadata objects already migrated/ownership-checked
let loadError = null;
const needsResync = new Set();
export const getLoadError = () => loadError;

function ensureLoaded(ctx) {
    const cm = ctx.chatMetadata;
    const key = chatKey(ctx);
    if (!cm) { loadError = null; return; }
    const cached = verified.get(cm);
    if (cm[EXT_ID] && cached?.key === key && cached?.raw === cm[EXT_ID]) { loadError = cached.error || null; return; }
    loadError = null;
    const rawOnServer = cm[EXT_ID];
    let recovered = recover(ctx, rawOnServer);
    if (recovered && !migrateMeta(recovered).meta) {
        dbgLog('error', 'Unreadable recovery copy; preserving server metadata.');
        recovered = null;
    }
    const raw = recovered || rawOnServer;
    verified.set(cm, { key, raw: rawOnServer });
    if (!raw) return;
    const { meta, notes } = migrateMeta(raw);
    if (!meta) {
        loadError = notes.join(' ');
        verified.set(cm, { key, raw: rawOnServer, error: loadError });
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
    verified.set(cm, { key, raw: meta });
    if (notes.length) dbgLog('info', 'Meta migration notes', notes);
    if (changed || recovered || !rawOnServer?.persist_seq) needsResync.add(key);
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
    if (!identity(ctx) && typeof document !== 'undefined') throw new Error('No stable chat filename. Open an existing saved chat before initialising.');
    ctx.chatMetadata[EXT_ID] = {
        v: META_VERSION, owner: ownerId(ctx), persist_seq: 0,
        config: { enabled: true, autoReconcile: true, interval: null },
        state: createEmptyState(protagonistName), snapshots: [], last_result: null, needs_review: false, examined: null,
    };
    await requirePersist(ctx);
    if (chatKey(getCtx()) !== chatKey(ctx)) throw new Error('Chat changed during initialization. State was saved to the original chat.');
    return ctx.chatMetadata[EXT_ID];
}

// Read back the exact server chat header; handle both array and wrapped API responses.
async function readSavedEnvelope(ctx) {
    const id = identity(ctx);
    const ch = ctx.characters?.[ctx.characterId];
    if (!id || !ctx.getRequestHeaders) return undefined;
    const url = id.group ? '/api/chats/group/get' : '/api/chats/get';
    const body = id.group ? { id: id.id } : { ch_name: ch.name, avatar_url: id.avatar, file_name: id.id };
    const res = await fetch(url, { method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-store', body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Chat readback failed (${res.status})`);
    const data = await res.json();
    const arr = Array.isArray(data) ? data : (data?.chat ?? data?.data);
    return Array.isArray(arr) ? (arr[0]?.chat_metadata?.[EXT_ID] ?? null) : null;
}

// Serialise server saves per chat; the journal is synchronous and is written before queuing.
const pending = new Map();
export async function persist(ctx = getCtx()) {
    const key = chatKey(ctx), cm = ctx.chatMetadata, meta = cm?.[EXT_ID];
    if (!meta) return false;
    const sameChat = () => chatKey(getCtx()) === key && getCtx().chatMetadata === cm;
    if (!sameChat()) return false;
    meta.persist_seq = (Number.isSafeInteger(meta.persist_seq) ? meta.persist_seq : 0) + 1;
    const expected = clone(meta);
    const backup = journal(ctx, expected);
    setStatus(ctx, backup.local ? 'Browser recovery saved; checking server chat header…' : 'Checking server chat header…');
    const previous = pending.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
        // The newest queued write will save the latest state. Older writes cannot overwrite it.
        const superseded = () => sameChat() && cm[EXT_ID]?.persist_seq !== expected.persist_seq;
        let error = '';
        try {
            if (!sameChat()) throw new Error('Chat switched before server save');
            if (superseded()) return backup.local;
            await ctx.saveMetadata?.();
            if (!sameChat()) throw new Error('Chat switched during server save');
            if (typeof ctx.saveChatConditional === 'function') await ctx.saveChatConditional();
            else if (typeof ctx.saveChat === 'function') await ctx.saveChat();
            for (const delay of [0, 300, 800, 1500]) {
                if (delay) await new Promise(resolve => setTimeout(resolve, delay));
                if (!sameChat()) throw new Error('Chat switched during readback');
                if (superseded()) return backup.local;
                const saved = await readSavedEnvelope(ctx);
                if (saved === undefined) {
                    if (typeof document === 'undefined' && !globalThis.localStorage) return true; // original headless mocks only
                    throw new Error('Server readback unavailable');
                }
                if (sameJson(saved, expected)) {
                    setStatus(ctx, `Saved and verified in server chat file${backup.local ? ' + browser recovery' : ''}.`);
                    dbgLog('info', 'Story State verified in server chat file.');
                    return true;
                }
            }
            throw new Error('Server chat header differs from saved Story State');
        } catch (e) { error = String(e.message || e); }
        if (backup.local) {
            if (sameChat() && !superseded()) setStatus(ctx, `Saved to browser recovery; server chat header not verified (${error}). Export for portability.`);
            dbgLog('warn', 'Server persistence not verified; browser recovery journal saved.', error);
            return true;
        }
        // Account mirror is queued by ST, not verified; never call it a confirmed save.
        if (sameChat() && !superseded()) setStatus(ctx, `SAVE NOT VERIFIED: ${error}. ${backup.reason || ''} Export before refreshing.`);
        dbgLog('error', 'Story State persistence failed', error);
        toast('error', `Story State save could not be verified: ${error}. Export before refreshing.`);
        return false;
    });
    pending.set(key, task);
    try { return await task; }
    finally { if (pending.get(key) === task) pending.delete(key); }
}
async function requirePersist(ctx = getCtx()) {
    const saved = await persist(ctx);
    emitChange();
    if (!saved) throw new Error('Story State is in memory but neither server nor browser storage could be verified. Export before refreshing.');
    return saved;
}
/** Called after CHAT_CHANGED/APP_READY, never during a read or render. */
export async function resyncRecovered() {
    if (!getMeta()) return;
    const key = chatKey();
    if (!needsResync.delete(key)) return;
    await requirePersist();
}

export async function setConfig(patch) {
    const meta = getMeta(); if (!meta) return;
    Object.assign(meta.config, patch);
    await requirePersist();
}
export async function setLastResult(summary) {
    const meta = getMeta(); if (!meta) return;
    meta.last_result = summary;
    await requirePersist();
}
/** Remember that messages up to `anchor` were examined with no resulting change (no snapshot/revision bump). */
export async function setExamined(anchor, lastResult) {
    const meta = getMeta(); if (!meta) return;
    meta.examined = anchor && anchor.index >= 0 ? anchor : null;
    if (lastResult) meta.last_result = lastResult;
    await requirePersist();
}
export async function setNeedsReview(flag) {
    const meta = getMeta(); if (!meta || meta.needs_review === flag) return;
    meta.needs_review = flag; await requirePersist();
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
    await requirePersist();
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
    await requirePersist();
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
    const key = chatKey(ctx);
    const validated = migrateMeta(rawEnvelope);
    if (!validated.meta) throw new StateValidationError(validated.notes);
    await initMeta();
    if (key !== chatKey()) throw new Error('Chat changed while importing. Import cancelled.');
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
