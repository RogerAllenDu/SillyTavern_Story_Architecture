/** Independent recovery journal. Primary storage remains chat_metadata. Never key by characterId (array index), title, or integrity alone. */
import { EXT_ID } from './constants.js';
import { fingerprintMessage, clone, nowIso } from './util.js';
import { dbgLog } from './debug.js';

const PREFIX = `${EXT_ID}:journal:v1:`;
const MIRROR = `${EXT_ID}_recovery_v1`;
const MAX_SERVER_RECORD = 200_000; // current state only; not full snapshot history
const MAX_SERVER_TOTAL = 1_000_000;
const status = new Map();

export function identity(ctx) {
    const ch = ctx.characters?.[ctx.characterId];
    const group = ctx.groupId ? String(ctx.groupId) : '';
    const id = String(ctx.getCurrentChatId?.() || ch?.chat || '').replace(/\.jsonl$/i, '');
    const avatar = group ? '' : String(ch?.avatar || '');
    if (!id || (!group && (!avatar || avatar === 'none'))) return null;
    const key = JSON.stringify([group ? 'group' : 'character', group || avatar, id]);
    return { key, id, avatar, group, first: fingerprintMessage(ctx.chat?.[0]), integrity: String(ctx.chatMetadata?.integrity || '') };
}
function namespace(ctx) {
    // Server-backed per-account namespace. A different account has a different map/namespace.
    const settings = ctx.extensionSettings;
    if (!settings) return null;
    let m = settings[MIRROR];
    if (!m || typeof m !== 'object' || typeof m.namespace !== 'string') {
        // A known account handle is preferable; otherwise persist a generated account namespace.
        const handle = ctx.currentUser?.handle || ctx.userHandle;
        const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        m = settings[MIRROR] = { namespace: handle ? `account:${handle}` : random, entries: {} };
        ctx.saveSettingsDebounced?.();
    }
    if (!m.entries || typeof m.entries !== 'object' || Array.isArray(m.entries)) m.entries = {};
    return m;
}
function storageKey(m, id) { return `${PREFIX}${m.namespace}:${encodeURIComponent(id.key)}`; }
function matches(record, id) {
    if (!record || record.key !== id.key || !record.envelope?.state) return false;
    // Same exact file name within account. Detect a replaced file if both independent markers changed.
    if (record.integrity && id.integrity && record.integrity !== id.integrity && record.first && id.first && record.first !== id.first) return false;
    return true;
}
function seq(e) { return Number.isSafeInteger(e?.persist_seq) ? e.persist_seq : 0; }
export function newer(a, b) {
    if (!b) return true;
    if (seq(a) !== seq(b)) return seq(a) > seq(b);
    return (a?.state?.revision ?? -1) > (b?.state?.revision ?? -1);
}
export function recover(ctx, raw) {
    const id = identity(ctx); if (!id) return null;
    // Do not create settings or local journal merely by rendering a blank chat.
    let m = ctx.extensionSettings?.[MIRROR];
    // If the account settings save was itself lost during immediate refresh, recover the
    // namespace only with an exact file identity AND the server's nonempty integrity UUID.
    // Never guess from a greeting/name or reuse an unrelated chat's journal.
    if (!m?.namespace && id.integrity && ctx.extensionSettings) {
        try {
            const storage = globalThis.localStorage, candidates = [];
            const suffix = `:${encodeURIComponent(id.key)}`;
            for (let i = 0; storage && i < storage.length; i++) {
                const key = storage.key(i);
                if (!key?.startsWith(PREFIX) || !key.endsWith(suffix)) continue;
                const rec = JSON.parse(storage.getItem(key) || 'null');
                if (matches(rec, id) && rec.integrity === id.integrity) candidates.push(key.slice(PREFIX.length, -suffix.length));
            }
            if (candidates.length === 1) {
                m = ctx.extensionSettings[MIRROR] = { namespace: candidates[0], entries: {} };
                ctx.saveSettingsDebounced?.();
            }
        } catch (e) { dbgLog('warn', 'Recovery namespace lookup failed', String(e)); }
    }
    if (!m?.namespace) return null;
    let local;
    try { local = JSON.parse(globalThis.localStorage?.getItem(storageKey(m, id)) || 'null'); }
    catch (e) { dbgLog('warn', 'Browser recovery journal read failed', String(e)); }
    const remote = m.entries?.[id.key];
    let best = null;
    for (const [source, record] of [['browser', local], ['account recovery', remote]]) {
        if (matches(record, id) && (!best || newer(record.envelope, best.envelope))) best = { source, envelope: record.envelope };
    }
    if (best && newer(best.envelope, raw)) {
        setStatus(ctx, `Recovered from ${best.source}; server chat header will be resynced.`);
        dbgLog('warn', `Restored exact-chat recovery copy (${best.source})`, { id: id.id, revision: best.envelope.state.revision, seq: seq(best.envelope) });
        return clone(best.envelope);
    }
    return null;
}
/** Save immediately, before any awaited metadata write. A settings mirror is a bounded per-file backup, not a shared story state. */
export function journal(ctx, envelope) {
    const id = identity(ctx); if (!id) return { local: false, mirror: false, reason: 'No stable chat filename/character identity.' };
    const m = namespace(ctx); if (!m) return { local: false, mirror: false, reason: 'No account settings available.' };
    const record = { key: id.key, integrity: id.integrity, first: id.first, saved_at: nowIso(), envelope: clone(envelope) };
    let local = false, mirror = false, reason = '';
    try {
        if (globalThis.localStorage) {
            const key = storageKey(m, id), text = JSON.stringify(record);
            globalThis.localStorage.setItem(key, text);
            local = globalThis.localStorage.getItem(key) === text;
        }
    } catch (e) { reason = `Browser storage: ${e.message}`; }
    // Keep only current state (plus config/coverage/result) in the account settings mirror.
    // Full snapshots are retained in chat metadata and browser journal.
    const compact = { ...record, envelope: { ...record.envelope, snapshots: [] } };
    try {
        if (JSON.stringify(compact).length <= MAX_SERVER_RECORD) {
            const entries = { ...m.entries, [id.key]: compact };
            if (JSON.stringify(entries).length <= MAX_SERVER_TOTAL) {
                m.entries = entries; ctx.saveSettingsDebounced?.(); mirror = true;
            } else reason += ' Account recovery mirror is full; export or use server chat metadata.';
        } else reason += ' Current state too large for account recovery mirror.';
    } catch (e) { reason += ` Account mirror: ${e.message}`; }
    if (reason) dbgLog('warn', reason);
    return { local, mirror, reason };
}
export function setStatus(ctx, value) { const id = identity(ctx); if (id) status.set(id.key, value); }
export function getStatus(ctx) { const id = identity(ctx); return id ? { id: id.id, avatar: id.avatar || `group ${id.group}`, text: status.get(id.key) || 'Loaded from chat metadata; next save will verify storage.' } : { id: '', avatar: '', text: 'No stable chat selected. Open a saved chat first.' }; }
/** Canonical object comparison for API readback regardless of property order. */
export function sameJson(a, b) {
    function stable(v) { if (Array.isArray(v)) return v.map(stable); if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])); return v; }
    return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}
