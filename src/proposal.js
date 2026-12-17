import { supportsNovelMode } from './novel-mode.js';
/**
 * proposal.js — parsing, local validation and application of the model's reconciliation proposal.
 *
 * Trust model: the language model only PROPOSES evidence-backed updates to EXISTING structure
 * (plus facts/threads that visibly surfaced in the transcript). Nothing is applied until it passes:
 *   1. JSON parsing,  2. structural validation (types/enums/schema_version → hard errors),
 *   3. per-item grounding (valid evidence message indices, existing ids, agency guard → item dropped),
 *   4. full-state validation of the merged result (done by the caller via validateState).
 *
 * The extension never creates arcs, quests, encounters or events; arcs can only be created manually.
 */
import { ENUMS, LIMITS, STATE_SCHEMA_VERSION } from './constants.js';
import { clone, clip, isPlainObject, escapeRegExp, uid } from './util.js';
import { readStr, readEnum, readStrArr } from './schema.js';

const S = LIMITS.str;

// ───────────────────────────── JSON extraction ─────────────────────────────

/**
 * Turn whatever the model returned into a JS object. Accepts an object, a JSON string,
 * a fenced ```json block, or prose with one top-level JSON object inside.
 * @returns {{ok:boolean, value?:object, error?:string}}
 */
export function parseModelJson(raw) {
    if (isPlainObject(raw)) return finish(raw);
    if (typeof raw !== 'string') return { ok: false, error: 'Model returned no text.' };
    let text = raw.trim();
    if (!text) return { ok: false, error: 'Model returned an empty response.' };
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) text = fence[1].trim();
    try { return finish(JSON.parse(text)); } catch { /* fall through to brace scan */ }
    const slice = extractFirstObject(text);
    if (!slice) return { ok: false, error: 'No JSON object found in the model response.' };
    try { return finish(JSON.parse(slice)); } catch (e) { return { ok: false, error: `Invalid JSON: ${e.message}` }; }
}
function finish(v) {
    if (!isPlainObject(v)) return { ok: false, error: 'Model JSON is not an object.' };
    if (Object.keys(v).length === 0) {
        return { ok: false, error: 'Model returned an empty object ({}). Structured output may be unsupported by the selected model/source, or the response was cut off.' };
    }
    return { ok: true, value: v };
}
/** Balanced-brace scan that respects string literals. */
function extractFirstObject(text) {
    const start = text.indexOf('{');
    if (start < 0) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
    }
    return null;
}

// ───────────────────────────── Agency guard ─────────────────────────────

const AGENCY_VERBS = 'feel(?:s|ing)?|felt|think(?:s|ing)?|thought|decid(?:e|es|ed|ing)|want(?:s|ed|ing)?|lov(?:e|es|ed|ing)|agree(?:s|d|ing)?|consent(?:s|ed|ing)?|intend(?:s|ed|ing)?|plan(?:s|ned|ning)?|trust(?:s|ed|ing)?|desire(?:s|d)?|fear(?:s|ed)?|promise(?:s|d)?|choos(?:e|es|ing)|chose|resolv(?:e|es|ed)|realiz(?:e|es|ed)|accept(?:s|ed)?|refus(?:e|es|ed)|falls?\\s+(?:in\\s+love|for)|fell\\s+(?:in\\s+love|for)|swear(?:s)?|vow(?:s|ed)?|longs?|yearn(?:s|ed)?|believ(?:e|es|ed)|suspect(?:s|ed)?|worr(?:y|ies|ied)';
const AGENCY_NOUNS = 'feelings?|thoughts?|intentions?|desires?|consent|decisions?|choices?|motives?|emotions?|plans?|wishes|will';

/**
 * Heuristic guard: matches "<Protagonist> feels/decides/wants/agrees…" and "<Protagonist>'s feelings/consent/…".
 * Deliberately conservative — a false positive only drops one proposed item (never the whole update).
 * It cannot be exhaustive, which is why the prompt also forbids this and the user can roll back.
 */
export function buildAgencyRegex(protagonistName) {
    const n = escapeRegExp(String(protagonistName || 'Dragon').trim() || 'Dragon');
    const adverb = '(?:\\s+(?:\\w+ly|also|still|now|then|already|just|even|truly))?';
    return new RegExp(`\\b${n}\\b(?!['’]s)${adverb}\\s+(?:${AGENCY_VERBS})\\b|\\b${n}['’]s\\s+(?:true\\s+|own\\s+)?(?:${AGENCY_NOUNS})\\b`, 'i');
}

// ───────────────────────────── Proposal validation ─────────────────────────────

const SECTIONS = ['arc_updates', 'thread_updates', 'character_arc_updates', 'heroine_updates', 'faction_updates', 'continuity_updates'];
const KNOWN_KEYS = new Set(['schema_version', 'no_change', 'changes_summary', 'current_situation', 'main_arc_id', 'progression_update', ...SECTIONS]);

/**
 * @param {object} raw parsed model JSON
 * @param {{state:object, windowIndices:Set<number>, protagonist?:string, agencyGuard?:boolean}} ctx
 * @returns {{ok:boolean, errors:string[], warnings:string[], dropped:{section:string,reason:string,label:string}[], proposal:object|null}}
 */
export function validateProposal(raw, ctx) {
    const c = { errors: [], warnings: [] };
    const dropped = [];
    const agencyRe = ctx.agencyGuard === false ? null : buildAgencyRegex(ctx.protagonist);

    if (!isPlainObject(raw)) return { ok: false, errors: ['Proposal must be a JSON object.'], warnings: [], dropped, proposal: null };
    if (raw.schema_version !== STATE_SCHEMA_VERSION) c.errors.push(`schema_version must be ${STATE_SCHEMA_VERSION} (got ${JSON.stringify(raw.schema_version)}).`);
    for (const k of Object.keys(raw)) if (!KNOWN_KEYS.has(k)) c.warnings.push(`Ignored unknown key "${k}".`);
    if (raw.no_change !== undefined && typeof raw.no_change !== 'boolean') c.errors.push('no_change: expected true/false');

    const proposal = {
        no_change: raw.no_change === true,
        changes_summary: readStr(raw, 'changes_summary', 400, c, '$'),
        current_situation: readStr(raw, 'current_situation', S.summary, c, '$'),
        main_arc_id: '',
        progression: null,
    };
    if (proposal.current_situation && agencyRe?.test(proposal.current_situation)) {
        dropped.push({ section: 'current_situation', reason: 'agency guard', label: clip(proposal.current_situation, 80) });
        proposal.current_situation = '';
    }

    const evidenceOf = (item, section, label) => {
        const ev = Array.isArray(item.evidence) ? item.evidence.filter(n => Number.isInteger(n) && ctx.windowIndices.has(n)) : [];
        if (!ev.length) { dropped.push({ section, reason: 'no valid evidence message index', label }); return null; }
        return [...new Set(ev)].slice(0, S.evidence);
    };
    const guard = (fields, section, label) => {
        if (!agencyRe) return true;
        const hit = Object.values(fields).flat().find(v => typeof v === 'string' && agencyRe.test(v));
        if (hit) { dropped.push({ section, reason: `agency guard (“${clip(hit, 60)}”)`, label }); return false; }
        return true;
    };

    /** Generic reader for list sections. `build(item, path)` returns {fields, label, match} or null. */
    const readSection = (key, build) => {
        const v = raw[key];
        if (v === undefined || v === null) return [];
        if (!Array.isArray(v)) { c.errors.push(`${key}: expected an array`); return []; }
        let items = v;
        if (items.length > LIMITS.proposalItemsPerSection) {
            c.warnings.push(`${key}: only the first ${LIMITS.proposalItemsPerSection} of ${items.length} items were considered.`);
            items = items.slice(0, LIMITS.proposalItemsPerSection);
        }
        const out = [];
        items.forEach((item, i) => {
            const path = `${key}[${i}]`;
            if (!isPlainObject(item)) { c.errors.push(`${path}: expected an object`); return; }
            const before = c.errors.length;
            const built = build(item, path);
            if (!built || c.errors.length > before) return;
            if (!Object.keys(built.fields).length) return; // nothing to change → silently skipped
            const evidence = evidenceOf(item, key, built.label);
            if (!evidence) return;
            if (!guard(built.fields, key, built.label)) return;
            out.push({ ...built, evidence });
        });
        return out;
    };
    const nonEmpty = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => Array.isArray(v) ? v.length : v !== ''));
    const existing = (list, id) => (id ? list.find(x => x.id === id) : null);
    const byName = (list, key, val) => list.find(x => String(x[key]).toLowerCase() === String(val).toLowerCase());

    // arcs — existing only
    proposal.arc_updates = readSection('arc_updates', (it, p) => {
        const id = readStr(it, 'arc_id', 64, c, p);
        const arc = existing(ctx.state.arcs, id);
        if (!arc || arc.status === 'archived') { dropped.push({ section: 'arc_updates', reason: 'unknown or archived arc_id (arcs are never created automatically)', label: id || '(blank)' }); return null; }
        return {
            id, label: arc.title,
            fields: nonEmpty({
                status: readEnum(it, 'status', ['active', 'paused', 'resolved'], '', c, p),
                immediate_objective: readStr(it, 'immediate_objective', S.medium, c, p),
                summary: readStr(it, 'summary', S.summary, c, p),
                add_completed_beats: readStrArr(it, 'add_completed_beats', 6, 200, c, p),
            }),
        };
    });

    // Main arc selection is restricted to an arc already present in the Series State.
    // A planned arc can become main only when the same evidence-backed proposal activates it.
    const requestedMainArc = readStr(raw, 'main_arc_id', 64, c, '$');
    if (requestedMainArc) {
        const target = existing(ctx.state.arcs, requestedMainArc);
        const arcUpdate = proposal.arc_updates.find(x => x.id === requestedMainArc);
        const resultingStatus = arcUpdate?.fields?.status || target?.status;
        if (!target || target.status === 'archived' || resultingStatus !== 'active') {
            dropped.push({ section: 'main_arc_id', reason: 'main arc must reference an existing non-archived arc that is active after this update', label: requestedMainArc });
        } else {
            proposal.main_arc_id = requestedMainArc;
        }
    }

    proposal.thread_updates = readSection('thread_updates', (it, p) => {
        const id = readStr(it, 'id', 64, c, p);
        const title = readStr(it, 'title', S.title, c, p);
        const arcId = readStr(it, 'arc_id', 64, c, p);
        let target = existing(ctx.state.threads, id) || (!id && title ? byName(ctx.state.threads, 'title', title) : null);
        if (id && !target) { dropped.push({ section: 'thread_updates', reason: 'unknown thread id', label: id }); return null; }
        const fields = nonEmpty({
            title, summary: readStr(it, 'summary', S.medium + 100, c, p),
            status: readEnum(it, 'status', ENUMS.threadStatus, '', c, p),
            arc_id: arcId && ctx.state.arcs.some(a => a.id === arcId) ? arcId : '',
            resolution: readStr(it, 'resolution', S.medium, c, p),
        });
        if (!target && !title) { dropped.push({ section: 'thread_updates', reason: 'new thread without a title', label: '(blank)' }); return null; }
        return { id: target?.id ?? '', op: target ? 'update' : 'add', label: title || target?.title, fields };
    });

    proposal.character_arc_updates = readSection('character_arc_updates', (it, p) => {
        const id = readStr(it, 'id', 64, c, p), name = readStr(it, 'name', S.name, c, p);
        const target = existing(ctx.state.character_arcs, id) || (!id && name ? byName(ctx.state.character_arcs, 'name', name) : null);
        if (id && !target) { dropped.push({ section: 'character_arc_updates', reason: 'unknown id', label: id }); return null; }
        if (!target && !name) { dropped.push({ section: 'character_arc_updates', reason: 'new entry without a name', label: '(blank)' }); return null; }
        return {
            id: target?.id ?? '', op: target ? 'update' : 'add', label: name || target?.name,
            fields: nonEmpty({
                name, role: readStr(it, 'role', S.short, c, p), summary: readStr(it, 'summary', S.summary, c, p),
                current_state: readStr(it, 'current_state', S.medium, c, p),
                status: readEnum(it, 'status', ['active', 'dormant', 'resolved'], '', c, p),
            }),
        };
    });

    // heroines — note: there is deliberately NO field for the protagonist's side of a relationship.
    proposal.heroine_updates = readSection('heroine_updates', (it, p) => {
        const id = readStr(it, 'id', 64, c, p), name = readStr(it, 'name', S.name, c, p);
        const target = existing(ctx.state.heroines, id) || (!id && name ? byName(ctx.state.heroines, 'name', name) : null);
        if (id && !target) { dropped.push({ section: 'heroine_updates', reason: 'unknown id', label: id }); return null; }
        if (!target && !name) { dropped.push({ section: 'heroine_updates', reason: 'new entry without a name', label: '(blank)' }); return null; }
        const age = it.age === undefined ? 0 : it.age;
        if (!Number.isInteger(age) || age < 0) { c.errors.push(`${p}.age: expected a non-negative integer (0 means no age update)`); return null; }
        if (!target && age < 18) { dropped.push({ section: 'heroine_updates', reason: 'new heroine requires an explicitly established age of 18 or older', label: name || '(unknown)' }); return null; }
        if (target && age > 0 && age < 18) { dropped.push({ section: 'heroine_updates', reason: 'romantic heroine records cannot contain a minor', label: name || target.name }); return null; }
        return {
            id: target?.id ?? '', op: target ? 'update' : 'add', label: name || target?.name,
            fields: nonEmpty({
                name, age: age >= 18 ? age : '', stage: readStr(it, 'stage', S.short, c, p), summary: readStr(it, 'summary', S.summary, c, p),
                open_tension: readStr(it, 'open_tension', S.medium, c, p),
                status: readEnum(it, 'status', ['active', 'dormant'], '', c, p),
            }),
        };
    });

    proposal.faction_updates = readSection('faction_updates', (it, p) => {
        const id = readStr(it, 'id', 64, c, p), name = readStr(it, 'name', S.name, c, p);
        const target = existing(ctx.state.factions, id) || (!id && name ? byName(ctx.state.factions, 'name', name) : null);
        if (id && !target) { dropped.push({ section: 'faction_updates', reason: 'unknown id', label: id }); return null; }
        if (!target && !name) { dropped.push({ section: 'faction_updates', reason: 'new entry without a name', label: '(blank)' }); return null; }
        return {
            id: target?.id ?? '', op: target ? 'update' : 'add', label: name || target?.name,
            fields: nonEmpty({
                name, goal: readStr(it, 'goal', S.medium, c, p), stance: readStr(it, 'stance', S.medium, c, p),
                status: readEnum(it, 'status', ['active', 'dormant'], '', c, p),
            }),
        };
    });

    proposal.continuity_updates = readSection('continuity_updates', (it, p) => {
        const id = readStr(it, 'id', 64, c, p), text = readStr(it, 'text', S.medium + 100, c, p);
        const kind = readEnum(it, 'kind', ENUMS.continuityKind, '', c, p);
        const source = readStr(it, 'source', S.short, c, p);
        const target = existing(ctx.state.continuity, id) || (!id && text ? byName(ctx.state.continuity, 'text', text) : null);
        if (id && !target) { dropped.push({ section: 'continuity_updates', reason: 'unknown id', label: id }); return null; }
        if (!target) {
            if (!text || !kind) { dropped.push({ section: 'continuity_updates', reason: 'new entry needs kind and text', label: clip(text, 60) || '(blank)' }); return null; }
            if (kind === 'npc_claim' && !source) { dropped.push({ section: 'continuity_updates', reason: 'npc_claim needs a source (who claimed it)', label: clip(text, 60) }); return null; }
        }
        return {
            id: target?.id ?? '', op: target ? 'update' : 'add', label: clip(text || target?.text, 70),
            fields: nonEmpty({
                kind, text, source, status: readEnum(it, 'status', ENUMS.continuityStatus, '', c, p),
                resolution: readStr(it, 'resolution', S.medium, c, p),
            }),
        };
    });

    // progression (single object)
    if (raw.progression_update !== undefined && raw.progression_update !== null) {
        const it = raw.progression_update;
        if (!isPlainObject(it)) c.errors.push('progression_update: expected an object');
        else {
            const fields = nonEmpty({
                rank: readStr(it, 'rank', S.short, c, 'progression_update'),
                summary: readStr(it, 'summary', S.summary, c, 'progression_update'),
                add_abilities: readStrArr(it, 'add_abilities', 6, S.short, c, 'progression_update'),
                add_milestones: readStrArr(it, 'add_milestones', 6, 200, c, 'progression_update'),
            });
            if (Object.keys(fields).length) {
                const ev = evidenceOf(it, 'progression_update', 'progression');
                if (ev && guard(fields, 'progression_update', 'progression')) proposal.progression = { fields, evidence: ev };
            }
        }
    }

    return { ok: c.errors.length === 0, errors: c.errors, warnings: c.warnings, dropped, proposal: c.errors.length ? null : proposal };
}

// ───────────────────────────── Proposal application ─────────────────────────────

/**
 * Apply a validated proposal to a CLONE of the state. Never mutates the input.
 * Capacity limits are enforced here (excess additions are skipped with a warning).
 * @returns {{state:object, changes:{section:string, op:string, label:string}[], warnings:string[]}}
 */
export function applyProposal(state, proposal) {
    const s = clone(state);
    const changes = [];
    const warnings = [];
    const note = (section, op, label) => changes.push({ section, op, label: clip(label, 80) });

    if (proposal.current_situation) { s.current_situation = proposal.current_situation; note('current_situation', 'update', 'current situation'); }

    for (const u of proposal.arc_updates) {
        const arc = s.arcs.find(a => a.id === u.id);
        if (!arc) continue;
        const f = u.fields;
        if (f.status) arc.status = f.status;
        if (f.immediate_objective) arc.immediate_objective = f.immediate_objective;
        if (f.summary && !(supportsNovelMode(s) && arc.origin === 'manual')) arc.summary = f.summary;
        if (f.add_completed_beats) {
            for (const b of f.add_completed_beats) if (!arc.completed_beats.includes(b)) arc.completed_beats.push(b);
            arc.completed_beats = arc.completed_beats.slice(-LIMITS.completedBeats);
        }
        note('arcs', 'update', arc.title);
    }

    if (proposal.main_arc_id) {
        const chosen = s.arcs.find(a => a.id === proposal.main_arc_id && a.status === 'active');
        if (chosen) {
            s.main_arc_id = chosen.id;
            note('arcs', 'set-main', chosen.title);
        }
    } else {
        const currentMain = s.arcs.find(a => a.id === s.main_arc_id);
        if (currentMain && ['resolved', 'archived'].includes(currentMain.status)) {
            const nextMain = s.arcs.find(a => a.id !== currentMain.id && a.status === 'active');
            s.main_arc_id = nextMain?.id ?? null;
            if (nextMain) note('arcs', 'promote-main', nextMain.title);
            else note('arcs', 'clear-main', currentMain.title);
        }
    }

    const upsertList = (list, updates, prefix, limit, section, build) => {
        for (const u of updates) {
            if (u.op === 'update') {
                const target = list.find(x => x.id === u.id);
                if (!target) continue;
                const fields = { ...u.fields };
                // Matched by name/title/text ignoring case: keep the existing spelling, never rename via casing.
                for (const k of ['title', 'name', 'text']) {
                    if (fields[k] && target[k] && String(fields[k]).toLowerCase() === String(target[k]).toLowerCase()) delete fields[k];
                }
                Object.assign(target, fields);
                note(section, 'update', u.label);
            } else {
                if (list.length >= limit) { warnings.push(`${section}: at capacity (${limit}); skipped adding “${u.label}”. Prune old entries to make room.`); continue; }
                list.push(build(uid(prefix), u.fields));
                note(section, 'add', u.label);
            }
        }
    };
    upsertList(s.threads, proposal.thread_updates, 'thr', LIMITS.threads, 'threads', (id, f) => ({
        id, title: f.title, summary: f.summary ?? '', status: f.status ?? 'active', arc_id: f.arc_id ?? null, resolution: f.resolution ?? '', origin: 'auto',
    }));
    upsertList(s.character_arcs, proposal.character_arc_updates, 'chr', LIMITS.characterArcs, 'character_arcs', (id, f) => ({
        id, name: f.name, role: f.role ?? '', summary: f.summary ?? '', current_state: f.current_state ?? '', status: f.status ?? 'active', pinned: false, origin: 'auto',
    }));
    upsertList(s.heroines, proposal.heroine_updates, 'her', LIMITS.heroines, 'heroines', (id, f) => ({
        id, name: f.name, age: f.age, stage: f.stage ?? '', summary: f.summary ?? '', open_tension: f.open_tension ?? '', dragon_declared: '', status: f.status ?? 'active', pinned: false, origin: 'auto',
    }));
    upsertList(s.factions, proposal.faction_updates, 'fac', LIMITS.factions, 'factions', (id, f) => ({
        id, name: f.name, goal: f.goal ?? '', stance: f.stance ?? '', status: f.status ?? 'active', origin: 'auto',
    }));
    upsertList(s.continuity, proposal.continuity_updates, 'con', LIMITS.continuity, 'continuity', (id, f) => ({
        id, kind: f.kind, text: f.text, source: f.source ?? '', status: f.status ?? 'active', resolution: f.resolution ?? '', pinned: false, origin: 'auto',
    }));

    if (proposal.progression) {
        const f = proposal.progression.fields;
        if (f.rank) s.progression.rank = f.rank;
        if (f.summary) s.progression.summary = f.summary;
        for (const a of f.add_abilities ?? []) if (!s.progression.abilities.includes(a)) s.progression.abilities.push(a);
        for (const m of f.add_milestones ?? []) if (!s.progression.milestones.includes(m)) s.progression.milestones.push(m);
        s.progression.abilities = s.progression.abilities.slice(-LIMITS.abilities);
        s.progression.milestones = s.progression.milestones.slice(-LIMITS.milestones);
        note('progression', 'update', 'progression');
    }
    return { state: s, changes, warnings };
}
