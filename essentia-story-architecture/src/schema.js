/**
 * schema.js — the canonical story-state shape, its local validator, and the
 * JSON Schema sent to the model for reconciliation updates.
 *
 * Pure functions only (no SillyTavern access) so everything here is unit-testable.
 */
import { STATE_SCHEMA_VERSION, LIMITS, ENUMS } from './constants.js';
import { uid, clip, isPlainObject, nowIso } from './util.js';

// ───────────────────────────── State factory ─────────────────────────────

export function createEmptyState(protagonistName = 'Dragon') {
    return {
        schema_version: STATE_SCHEMA_VERSION,
        revision: 0,
        updated_at: nowIso(),
        /** Reconcile coverage anchor: the last chat message whose events are reflected in this state. */
        covered: { index: -1, hash: null, hash_prev: null },
        series_bible: {
            title: '', premise: '', tone: '', series_objective: '',
            world_rules: [], themes: [], protagonist_name: protagonistName, notes: '',
        },
        /** Where/when the story is right now (one short paragraph). */
        current_situation: '',
        main_arc_id: null,
        arcs: [],
        threads: [],
        character_arcs: [],
        heroines: [],
        progression: { rank: '', summary: '', abilities: [], milestones: [] },
        factions: [],
        continuity: [],
    };
}

// ───────────────────────────── Validator helpers ─────────────────────────────

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const S = LIMITS.str;

function rStr(o, k, max, c, path, def = '') {
    const v = o[k];
    if (v === undefined || v === null) return def;
    if (typeof v !== 'string') { c.errors.push(`${path}.${k}: expected a string`); return def; }
    const t = v.trim();
    if (t.length > max) c.warnings.push(`${path}.${k}: truncated to ${max} characters`);
    return clip(t, max);
}
function rEnum(o, k, allowed, def, c, path) {
    const v = o[k];
    if (v === undefined || v === null || v === '') return def;
    if (!allowed.includes(v)) { c.errors.push(`${path}.${k}: "${v}" is not one of ${allowed.join('|')}`); return def; }
    return v;
}
function rBool(o, k, def, c, path) {
    const v = o[k];
    if (v === undefined || v === null) return def;
    if (typeof v !== 'boolean') { c.errors.push(`${path}.${k}: expected true/false`); return def; }
    return v;
}
function rStrArr(o, k, maxItems, maxLen, c, path) {
    const v = o[k];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) { c.errors.push(`${path}.${k}: expected an array of strings`); return []; }
    const out = [];
    for (const [i, item] of v.entries()) {
        if (typeof item !== 'string') { c.errors.push(`${path}.${k}[${i}]: expected a string`); continue; }
        const t = clip(item.trim(), maxLen);
        if (t && !out.includes(t)) out.push(t);
    }
    if (out.length > maxItems) { c.warnings.push(`${path}.${k}: kept the first ${maxItems} of ${out.length} entries`); out.length = maxItems; }
    return out;
}
function rId(o, prefix, seen, c, path) {
    let id = o.id;
    if (id === undefined || id === null || id === '') id = uid(prefix);
    else if (typeof id !== 'string' || !ID_RE.test(id)) { c.errors.push(`${path}.id: invalid id`); id = uid(prefix); }
    if (seen.has(id)) { c.errors.push(`${path}.id: duplicate id "${id}"`); id = uid(prefix); }
    seen.add(id);
    return id;
}
function rList(input, key, max, c, build) {
    const v = input[key];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) { c.errors.push(`${key}: expected an array`); return []; }
    if (v.length > max) { c.errors.push(`${key}: ${v.length} entries exceeds the limit of ${max}`); return []; }
    const seen = new Set();
    const out = [];
    v.forEach((item, i) => {
        const path = `${key}[${i}]`;
        if (!isPlainObject(item)) { c.errors.push(`${path}: expected an object`); return; }
        out.push(build(item, path, seen));
    });
    return out;
}

const KNOWN_TOP = new Set(['schema_version', 'revision', 'updated_at', 'covered', 'series_bible', 'current_situation',
    'main_arc_id', 'arcs', 'threads', 'character_arcs', 'heroines', 'progression', 'factions', 'continuity']);

// ───────────────────────────── State validator ─────────────────────────────

/**
 * Validate and normalise a state object.
 * - Missing optional fields are filled with defaults; over-long strings are truncated (warning).
 * - Wrong types, bad enums, duplicate ids and oversize collections are ERRORS (state is rejected).
 * @returns {{ok:boolean, errors:string[], warnings:string[], state:object|null}}
 */
export function validateState(input) {
    const c = { errors: [], warnings: [] };
    if (!isPlainObject(input)) return { ok: false, errors: ['State must be a JSON object.'], warnings: [], state: null };
    if (input.schema_version !== STATE_SCHEMA_VERSION) {
        c.errors.push(`schema_version must be ${STATE_SCHEMA_VERSION} (got ${JSON.stringify(input.schema_version)}).`);
    }
    for (const k of Object.keys(input)) if (!KNOWN_TOP.has(k)) c.warnings.push(`Ignored unknown top-level key "${k}".`);

    const s = createEmptyState();
    s.revision = Number.isInteger(input.revision) && input.revision >= 0 ? input.revision : 0;
    s.updated_at = typeof input.updated_at === 'string' ? input.updated_at : nowIso();

    // coverage anchor
    const cov = isPlainObject(input.covered) ? input.covered : {};
    s.covered = {
        index: Number.isInteger(cov.index) && cov.index >= -1 ? cov.index : -1,
        hash: typeof cov.hash === 'string' ? cov.hash : null,
        hash_prev: typeof cov.hash_prev === 'string' ? cov.hash_prev : null,
    };
    if (s.covered.index === -1) s.covered.hash = s.covered.hash_prev = null;

    // series bible
    const b = isPlainObject(input.series_bible) ? input.series_bible : {};
    if (input.series_bible !== undefined && !isPlainObject(input.series_bible)) c.errors.push('series_bible: expected an object');
    s.series_bible = {
        title: rStr(b, 'title', S.title, c, 'series_bible'),
        premise: rStr(b, 'premise', S.long, c, 'series_bible'),
        tone: rStr(b, 'tone', S.medium, c, 'series_bible'),
        series_objective: rStr(b, 'series_objective', S.summary, c, 'series_bible'),
        world_rules: rStrArr(b, 'world_rules', LIMITS.worldRules, S.medium, c, 'series_bible'),
        themes: rStrArr(b, 'themes', LIMITS.themes, 80, c, 'series_bible'),
        protagonist_name: rStr(b, 'protagonist_name', S.name, c, 'series_bible', 'Dragon') || 'Dragon',
        notes: rStr(b, 'notes', S.long, c, 'series_bible'),
    };
    s.current_situation = rStr(input, 'current_situation', S.summary, c, '$');

    s.arcs = rList(input, 'arcs', LIMITS.arcs, c, (o, p, seen) => ({
        id: rId(o, 'arc', seen, c, p),
        title: rStr(o, 'title', S.title, c, p),
        status: rEnum(o, 'status', ENUMS.arcStatus, 'planned', c, p),
        summary: rStr(o, 'summary', S.summary, c, p),
        stakes: rStr(o, 'stakes', S.medium, c, p),
        immediate_objective: rStr(o, 'immediate_objective', S.medium, c, p),
        completed_beats: rStrArr(o, 'completed_beats', LIMITS.completedBeats, 200, c, p),
        origin: rEnum(o, 'origin', ENUMS.origin, 'manual', c, p),
    }));
    for (const a of s.arcs) if (!a.title) c.errors.push(`arc ${a.id}: title is required`);
    const arcIds = new Set(s.arcs.map(a => a.id));

    if (input.main_arc_id !== undefined && input.main_arc_id !== null && typeof input.main_arc_id !== 'string') {
        c.errors.push('main_arc_id: expected a string or null');
    } else if (typeof input.main_arc_id === 'string' && input.main_arc_id) {
        if (arcIds.has(input.main_arc_id)) s.main_arc_id = input.main_arc_id;
        else c.warnings.push(`main_arc_id "${input.main_arc_id}" does not exist; cleared.`);
    }

    s.threads = rList(input, 'threads', LIMITS.threads, c, (o, p, seen) => {
        const arc = rStr(o, 'arc_id', 64, c, p) || null;
        if (arc && !arcIds.has(arc)) c.warnings.push(`${p}.arc_id "${arc}" does not exist; cleared.`);
        return {
            id: rId(o, 'thr', seen, c, p),
            title: rStr(o, 'title', S.title, c, p),
            summary: rStr(o, 'summary', S.medium + 100, c, p),
            status: rEnum(o, 'status', ENUMS.threadStatus, 'active', c, p),
            arc_id: arc && arcIds.has(arc) ? arc : null,
            resolution: rStr(o, 'resolution', S.medium, c, p),
            origin: rEnum(o, 'origin', ENUMS.origin, 'manual', c, p),
        };
    });
    for (const t of s.threads) if (!t.title) c.errors.push(`thread ${t.id}: title is required`);

    s.character_arcs = rList(input, 'character_arcs', LIMITS.characterArcs, c, (o, p, seen) => ({
        id: rId(o, 'chr', seen, c, p),
        name: rStr(o, 'name', S.name, c, p),
        role: rStr(o, 'role', S.short, c, p),
        summary: rStr(o, 'summary', S.summary, c, p),
        current_state: rStr(o, 'current_state', S.medium, c, p),
        status: rEnum(o, 'status', ENUMS.characterArcStatus, 'active', c, p),
        pinned: rBool(o, 'pinned', false, c, p),
        origin: rEnum(o, 'origin', ENUMS.origin, 'manual', c, p),
    }));
    for (const x of s.character_arcs) if (!x.name) c.errors.push(`character_arc ${x.id}: name is required`);

    s.heroines = rList(input, 'heroines', LIMITS.heroines, c, (o, p, seen) => ({
        id: rId(o, 'her', seen, c, p),
        name: rStr(o, 'name', S.name, c, p),
        age: (o.age === undefined || o.age === null) ? null : (Number.isInteger(o.age) && o.age >= 18 ? o.age : (c.errors.push(`${p}.age: heroine age must be an integer of at least 18, or null when not established`), null)),
        stage: rStr(o, 'stage', S.short, c, p),
        summary: rStr(o, 'summary', S.summary, c, p),
        open_tension: rStr(o, 'open_tension', S.medium, c, p),
        /** ONLY what the player has explicitly declared for the protagonist. Never written by reconciliation. */
        dragon_declared: rStr(o, 'dragon_declared', S.medium, c, p),
        status: rEnum(o, 'status', ENUMS.heroineStatus, 'active', c, p),
        pinned: rBool(o, 'pinned', false, c, p),
        origin: rEnum(o, 'origin', ENUMS.origin, 'manual', c, p),
    }));
    for (const x of s.heroines) if (!x.name) c.errors.push(`heroine ${x.id}: name is required`);

    const pr = isPlainObject(input.progression) ? input.progression : {};
    if (input.progression !== undefined && !isPlainObject(input.progression)) c.errors.push('progression: expected an object');
    s.progression = {
        rank: rStr(pr, 'rank', S.short, c, 'progression'),
        summary: rStr(pr, 'summary', S.summary, c, 'progression'),
        abilities: rStrArr(pr, 'abilities', LIMITS.abilities, S.short, c, 'progression'),
        milestones: rStrArr(pr, 'milestones', LIMITS.milestones, 200, c, 'progression'),
    };

    s.factions = rList(input, 'factions', LIMITS.factions, c, (o, p, seen) => ({
        id: rId(o, 'fac', seen, c, p),
        name: rStr(o, 'name', S.name, c, p),
        goal: rStr(o, 'goal', S.medium, c, p),
        stance: rStr(o, 'stance', S.medium, c, p),
        status: rEnum(o, 'status', ENUMS.factionStatus, 'active', c, p),
        origin: rEnum(o, 'origin', ENUMS.origin, 'manual', c, p),
    }));
    for (const x of s.factions) if (!x.name) c.errors.push(`faction ${x.id}: name is required`);

    s.continuity = rList(input, 'continuity', LIMITS.continuity, c, (o, p, seen) => ({
        id: rId(o, 'con', seen, c, p),
        kind: rEnum(o, 'kind', ENUMS.continuityKind, 'fact', c, p),
        text: rStr(o, 'text', S.medium + 100, c, p),
        source: rStr(o, 'source', S.short, c, p),
        status: rEnum(o, 'status', ENUMS.continuityStatus, 'active', c, p),
        resolution: rStr(o, 'resolution', S.medium, c, p),
        pinned: rBool(o, 'pinned', false, c, p),
        origin: rEnum(o, 'origin', ENUMS.origin, 'manual', c, p),
    }));
    for (const x of s.continuity) if (!x.text) c.errors.push(`continuity ${x.id}: text is required`);

    return { ok: c.errors.length === 0, errors: c.errors, warnings: c.warnings, state: c.errors.length ? null : s };
}

/** True when the state holds nothing worth injecting (fresh/empty state). */
export function isStateEmpty(s) {
    if (!s) return true;
    const b = s.series_bible || {};
    return !(b.title || b.series_objective || b.premise || s.current_situation || s.arcs.length || s.threads.length
        || s.character_arcs.length || s.heroines.length || s.factions.length || s.continuity.length
        || s.progression.rank || s.progression.summary);
}

// ───────────────────────────── Model-facing JSON Schema ─────────────────────────────

/**
 * JSON Schema for the reconciliation *update proposal* (not the full state).
 *
 * Two variants:
 *  - portable (default): only type/properties/required/items/enum. No $schema, no additionalProperties,
 *    no unions, no nulls — the intersection accepted by OpenAI-style, Claude tool-input and Gemini
 *    responseSchema conversions. We make no assumption about any particular model's strictness.
 *  - strict: adds additionalProperties:false for OpenAI-style strict mode.
 *
 * "No change" convention: "" for strings, [] for arrays. Local validation (proposal.js) is authoritative.
 */
export function buildProposalJsonSchema({ strict = false } = {}) {
    const str = { type: 'string' };
    const strArr = { type: 'array', items: { type: 'string' } };
    const ints = { type: 'array', items: { type: 'integer' } };
    // Do not send enums for update fields: the empty-string no-change convention is
    // rejected by several provider response-schema validators (notably Gemini,
    // which returns HTTP 500 for enum[0] == ''). Local proposal validation remains
    // authoritative and enforces every allowed status/kind after parsing.
    const en = (_vals) => ({ type: 'string' });
    const obj = (props) => {
        const o = { type: 'object', properties: props, required: Object.keys(props) };
        if (strict) o.additionalProperties = false;
        return o;
    };
    const list = (props) => ({ type: 'array', items: obj(props) });

    return {
        name: 'EssentiaStateUpdate',
        description: 'Evidence-backed structural updates to a story-state tracker. Empty string / empty array means "no change".',
        strict: !!strict,
        returnInvalid: true,
        value: obj({
            schema_version: { type: 'integer' },
            no_change: { type: 'boolean' },
            changes_summary: str,
            current_situation: str,
            /** Existing arc id to make the main arc; empty string means no change. */
            main_arc_id: str,
            arc_updates: list({
                arc_id: str, status: en(['active', 'paused', 'resolved']), immediate_objective: str,
                summary: str, add_completed_beats: strArr, evidence: ints,
            }),
            thread_updates: list({
                id: str, title: str, summary: str, status: en(ENUMS.threadStatus), arc_id: str, resolution: str, evidence: ints,
            }),
            character_arc_updates: list({
                id: str, name: str, role: str, summary: str, current_state: str,
                status: en(['active', 'dormant', 'resolved']), evidence: ints,
            }),
            heroine_updates: list({
                id: str, name: str, age: { type: 'integer' }, stage: str, summary: str, open_tension: str,
                status: en(['active', 'dormant']), evidence: ints,
            }),
            progression_update: obj({ rank: str, summary: str, add_abilities: strArr, add_milestones: strArr, evidence: ints }),
            faction_updates: list({
                id: str, name: str, goal: str, stance: str, status: en(['active', 'dormant']), evidence: ints,
            }),
            continuity_updates: list({
                id: str, kind: en(ENUMS.continuityKind), text: str, source: str,
                status: en(ENUMS.continuityStatus), resolution: str, evidence: ints,
            }),
        }),
    };
}

// Re-exported so proposal.js can reuse the exact same field readers.
export { rStr as readStr, rEnum as readEnum, rStrArr as readStrArr };
