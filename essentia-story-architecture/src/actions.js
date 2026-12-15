/**
 * actions.js — manual controls. Every action is clone → mutate → full validation → commit (with an
 * automatic "Before: …" snapshot), so every manual change is validated and undoable.
 * None of these generate narrative content; they only store what the user typed.
 */
import { EXT_NAME, EXT_VERSION, EXT_ID, STATE_SCHEMA_VERSION } from './constants.js';
import { getCtx } from './ctx.js';
import { mutateState, getState, getMeta, importEnvelope, initMeta, restoreSnapshot, StateValidationError } from './store.js';
import { uid, isPlainObject, nowIso } from './util.js';

export { StateValidationError, restoreSnapshot, initMeta };

const ARC_FIELDS = ['title', 'status', 'summary', 'stakes', 'immediate_objective', 'completed_beats'];
const THREAD_FIELDS = ['title', 'summary', 'status', 'arc_id', 'resolution'];

function pick(obj, keys) {
    const out = {};
    for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
    return out;
}
const must = (list, id, what) => {
    const x = list.find(i => i.id === id);
    if (!x) throw new Error(`${what} not found.`);
    return x;
};

// ───────────────────────────── series bible & situation ─────────────────────────────
export const editSeriesBible = (fields) => mutateState('Edit Series Bible', 'manual', (s) => { Object.assign(s.series_bible, fields); });
export const setCurrentSituation = (text) => mutateState('Edit current situation', 'manual', (s) => { s.current_situation = text; });

// ───────────────────────────── arcs ─────────────────────────────
export async function addArc(fields, { makeMain = false } = {}) {
    const id = uid('arc');
    return mutateState(`Add arc “${fields.title ?? ''}”`, 'manual', (s) => {
        s.arcs.push({ id, status: 'planned', summary: '', stakes: '', immediate_objective: '', completed_beats: [], origin: 'manual', ...pick(fields, ARC_FIELDS) });
        if (makeMain || !s.main_arc_id) s.main_arc_id = id;
    }).then(() => id);
}
export const updateArc = (id, fields) => mutateState('Edit arc', 'manual', (s) => { Object.assign(must(s.arcs, id, 'Arc'), pick(fields, ARC_FIELDS)); });
export const setMainArc = (id) => mutateState('Set main arc', 'manual', (s) => {
    const a = must(s.arcs, id, 'Arc');
    if (a.status === 'archived') throw new Error('Restore the arc before making it the main arc.');
    s.main_arc_id = id;
});
export const archiveArc = (id) => mutateState('Archive arc', 'manual', (s) => {
    must(s.arcs, id, 'Arc').status = 'archived';
    if (s.main_arc_id === id) s.main_arc_id = null;
});
export const unarchiveArc = (id) => mutateState('Restore arc', 'manual', (s) => { must(s.arcs, id, 'Arc').status = 'paused'; });

// ───────────────────────────── threads ─────────────────────────────
export function addThread(fields) {
    return mutateState(`Add thread “${fields.title ?? ''}”`, 'manual', (s) => {
        s.threads.push({ id: uid('thr'), summary: '', status: 'active', arc_id: null, resolution: '', origin: 'manual', ...pick(fields, THREAD_FIELDS) });
    });
}
export const updateThread = (id, fields) => mutateState('Edit thread', 'manual', (s) => { Object.assign(must(s.threads, id, 'Thread'), pick(fields, THREAD_FIELDS)); });
export const resolveThread = (id, resolution = '') => mutateState('Resolve thread', 'manual', (s) => {
    const t = must(s.threads, id, 'Thread');
    t.status = 'resolved';
    if (resolution) t.resolution = resolution;
});
export const reopenThread = (id) => mutateState('Reopen thread', 'manual', (s) => { must(s.threads, id, 'Thread').status = 'active'; });

// ───────────────────────────── generic section / whole-state editing ─────────────────────────────
export const EDITABLE_SECTIONS = ['series_bible', 'current_situation', 'arcs', 'main_arc_id', 'threads', 'character_arcs', 'heroines', 'progression', 'factions', 'continuity'];

export function sectionToText(key) {
    const s = getState();
    return JSON.stringify(s[key], null, 2);
}
export async function editSection(key, jsonText) {
    if (!EDITABLE_SECTIONS.includes(key)) throw new Error(`Unknown section “${key}”.`);
    let value;
    try { value = JSON.parse(jsonText); } catch (e) { throw new Error(`Invalid JSON: ${e.message}`); }
    return mutateState(`Edit section ${key}`, 'manual', (s) => { s[key] = value; });
}

/** Whole state for the raw editor, without bookkeeping fields the user should not hand-edit. */
export function stateToEditorText() {
    const { covered, revision, updated_at, ...rest } = getState();
    void covered; void revision; void updated_at;
    return JSON.stringify(rest, null, 2);
}
export async function applyEditorText(jsonText) {
    let value;
    try { value = JSON.parse(jsonText); } catch (e) { throw new Error(`Invalid JSON: ${e.message}`); }
    if (!isPlainObject(value)) throw new Error('State must be a JSON object.');
    return mutateState('Raw edit', 'manual', (s) => ({ ...value, covered: s.covered, revision: s.revision, updated_at: s.updated_at }));
}

// ───────────────────────────── export / import ─────────────────────────────
export function buildExport({ includeSnapshots = true } = {}) {
    const meta = getMeta();
    if (!meta) throw new Error('This chat has no Story State.');
    const ctx = getCtx();
    return {
        format: EXT_ID,
        export_version: 1,
        schema_version: STATE_SCHEMA_VERSION,
        exported_at: nowIso(),
        generator: `${EXT_NAME} ${EXT_VERSION}`,
        chat_hint: String(ctx.getCurrentChatId?.() ?? ''),
        state: meta.state,
        snapshots: includeSnapshots ? meta.snapshots : [],
    };
}

/** Accepts an export wrapper, a bare state object, or a parent-chat envelope. */
export async function importFromText(text, { adoptSnapshots = true } = {}) {
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new Error(`Invalid JSON: ${e.message}`); }
    if (!isPlainObject(data)) throw new Error('Import must be a JSON object.');
    const envelope = isPlainObject(data.state) ? { state: data.state, snapshots: Array.isArray(data.snapshots) ? data.snapshots : [] }
        : { state: data, snapshots: [] };
    return importEnvelope(envelope, { adoptSnapshots, label: 'Import from file' });
}
