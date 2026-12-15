/**
 * migrate.js — versioned migration of story state and of the per-chat metadata envelope.
 *
 * To change the state shape in the future:
 *   1. bump STATE_SCHEMA_VERSION in constants.js,
 *   2. add MIGRATIONS[<oldVersion>] = (raw) => ({...raw, schema_version: <oldVersion + 1>, ...}),
 *   3. update schema.js (validator + factory) and add a test in test/run-tests.mjs.
 * Migrations run on: chat load, snapshot load, import. They never run on data newer than this build.
 */
import { STATE_SCHEMA_VERSION, META_VERSION } from './constants.js';
import { isPlainObject, clone } from './util.js';
import { validateState } from './schema.js';

/** v0 = unversioned / hand-written / early-draft shapes. Maps common aliases onto the v1 shape. */
function migrate0to1(raw) {
    const o = clone(raw);
    const asList = (v) => (Array.isArray(v) ? v : []);
    const titled = (x, key = 'title') => (typeof x === 'string' ? { [key]: x } : x);

    if (isPlainObject(o.bible) && !o.series_bible) o.series_bible = o.bible;
    if (typeof o.objective === 'string') { o.series_bible = { ...(o.series_bible || {}), series_objective: o.objective }; }
    if (typeof o.situation === 'string' && !o.current_situation) o.current_situation = o.situation;

    const arcs = asList(o.arcs).map(a => titled(a));
    if (isPlainObject(o.main_arc)) {
        const main = { id: o.main_arc.id || 'arc_main', status: 'active', ...o.main_arc };
        arcs.unshift(main);
        o.main_arc_id = main.id;
    }
    o.arcs = arcs;

    o.threads = asList(o.threads ?? o.active_threads ?? o.secondary_threads).map(t => titled(t));
    o.character_arcs = asList(o.character_arcs ?? o.recurring_character_arcs ?? o.characters).map(x => titled(x, 'name'));
    o.heroines = asList(o.heroines ?? o.harem ?? o.heroine_states).map(h => {
        const x = titled(h, 'name');
        if (x && x.stage === undefined && (x.relationship || x.state)) x.stage = String(x.relationship ?? x.state);
        return x;
    });
    if (typeof o.progression === 'string') o.progression = { summary: o.progression };

    const cont = asList(o.continuity);
    for (const f of asList(o.facts)) cont.push({ kind: 'fact', ...titled(f, 'text') });
    for (const r of asList(o.rumors)) cont.push({ kind: 'rumor', ...titled(r, 'text') });
    o.continuity = cont;

    for (const k of ['bible', 'objective', 'situation', 'main_arc', 'active_threads', 'secondary_threads', 'recurring_character_arcs',
        'characters', 'harem', 'heroine_states', 'facts', 'rumors']) delete o[k];
    o.schema_version = 1;
    return o;
}

const MIGRATIONS = { 0: migrate0to1 };

/**
 * Migrate a raw state to the current schema and validate it.
 * @returns {{ok:boolean, state:object|null, notes:string[], errors:string[], warnings:string[]}}
 */
export function migrateState(raw) {
    if (!isPlainObject(raw)) return { ok: false, state: null, notes: [], errors: ['State must be a JSON object.'], warnings: [] };
    let cur = clone(raw);
    let v = Number.isInteger(cur.schema_version) ? cur.schema_version : 0;
    const notes = [];
    if (v > STATE_SCHEMA_VERSION) {
        return { ok: false, state: null, notes, errors: [`State schema version ${v} is newer than this extension supports (${STATE_SCHEMA_VERSION}). Update the extension.`], warnings: [] };
    }
    if (v < 0) v = 0;
    while (v < STATE_SCHEMA_VERSION) {
        const fn = MIGRATIONS[v];
        if (!fn) return { ok: false, state: null, notes, errors: [`No migration path from schema version ${v}.`], warnings: [] };
        cur = fn(cur);
        notes.push(`Migrated state v${v} → v${cur.schema_version}.`);
        v = cur.schema_version;
    }
    const res = validateState(cur);
    return { ok: res.ok, state: res.state, notes, errors: res.errors, warnings: res.warnings };
}

/**
 * Migrate/repair the per-chat metadata envelope { v, owner, config, state, snapshots, last_result }.
 * Snapshots that cannot be migrated are dropped (reported in notes).
 */
export function migrateMeta(meta) {
    const notes = [];
    if (!isPlainObject(meta)) return { meta: null, notes: ['No metadata.'] };
    const out = {
        v: META_VERSION,
        persist_seq: Number.isSafeInteger(meta.persist_seq) && meta.persist_seq >= 0 ? meta.persist_seq : 0,
        owner: typeof meta.owner === 'string' ? meta.owner : null,
        config: {
            enabled: typeof meta.config?.enabled === 'boolean' ? meta.config.enabled : true,
            autoReconcile: typeof meta.config?.autoReconcile === 'boolean' ? meta.config.autoReconcile : true,
            interval: Number.isInteger(meta.config?.interval) && meta.config.interval > 0 ? meta.config.interval : null,
        },
        state: null,
        snapshots: [],
        last_result: isPlainObject(meta.last_result) ? meta.last_result : null,
        needs_review: meta.needs_review === true,
        /** "Looked at, nothing changed" pointer so no-op reconciles are not repeated. Not part of the state. */
        examined: isPlainObject(meta.examined) && Number.isInteger(meta.examined.index) && meta.examined.index >= 0
            ? { index: meta.examined.index, hash: String(meta.examined.hash ?? ''), hash_prev: meta.examined.hash_prev ?? null } : null,
    };
    const m = migrateState(meta.state);
    if (!m.ok) return { meta: null, notes: [...notes, ...m.errors.map(e => `State invalid: ${e}`)] };
    out.state = m.state;
    notes.push(...m.notes);
    for (const snap of Array.isArray(meta.snapshots) ? meta.snapshots : []) {
        if (!isPlainObject(snap) || typeof snap.id !== 'string') continue;
        const ms = migrateState(snap.state);
        if (!ms.ok) { notes.push(`Dropped unreadable snapshot ${snap.id}.`); continue; }
        out.snapshots.push({
            id: snap.id, ts: snap.ts || '', label: String(snap.label || 'Snapshot'), reason: String(snap.reason || ''),
            revision: Number.isInteger(snap.revision) ? snap.revision : 0, discarded: snap.discarded === true, state: ms.state,
        });
    }
    return { meta: out, notes };
}
