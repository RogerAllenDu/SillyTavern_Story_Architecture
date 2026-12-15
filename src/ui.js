/**
 * ui.js — settings drawer, floating compact panel, manager popups.
 * Uses only documented ST UI surfaces: #extensions_settings2 (settings drawer), #extensionsMenu (wand menu),
 * Popup / POPUP_TYPE / POPUP_RESULT from getContext(), and toastr. All text is inserted via textContent
 * (no innerHTML with state data), so story text can never inject markup.
 */
import { EXT_NAME, EXT_VERSION, ENUMS } from './constants.js';
import { getCtx, getSettings, saveSettings, toast } from './ctx.js';
import * as store from './store.js';
import * as A from './actions.js';
import { runReconcile, isReconciling } from './reconcile.js';
import { getDebug, setDebugConsole } from './debug.js';
import { clip, plural } from './util.js';

// ───────────────────────────── tiny DOM helper ─────────────────────────────
function el(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === false || v == null) continue;
        if (k === 'class') n.className = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else if (k === 'text') n.textContent = v;
        else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
}
const btn = (label, act, extra = {}) => el('button', { class: 'menu_button ess-btn', type: 'button', 'data-act': act, ...extra }, label);

async function safe(fn) {
    try { return await fn(); }
    catch (e) {
        console.error('[Essentia]', e);
        const detail = e instanceof store.StateValidationError ? e.errors.slice(0, 5).join('\n') : String(e?.message ?? e);
        toast('error', detail);
    }
}

// ───────────────────────────── popups ─────────────────────────────
function popupParts() { const { Popup, POPUP_TYPE, POPUP_RESULT } = getCtx(); return { Popup, POPUP_TYPE, POPUP_RESULT }; }

/** Modal form. Returns {key: value} on Save, null on Cancel. Values are read from our own element refs. */
async function formPopup(title, fields, initial = {}, { okButton = 'Save' } = {}) {
    const { Popup, POPUP_TYPE, POPUP_RESULT } = popupParts();
    const inputs = {};
    const root = el('div', { class: 'ess-form' }, el('h3', { text: title }));
    for (const f of fields) {
        let input;
        const val = initial[f.key] ?? '';
        if (f.type === 'textarea' || f.type === 'lines') input = el('textarea', { class: 'text_pole', rows: f.rows ?? 3, spellcheck: 'false' });
        else if (f.type === 'select') input = el('select', { class: 'text_pole' }, f.options.map(o => el('option', { value: o.value ?? o }, o.label ?? o)));
        else input = el('input', { class: 'text_pole', type: 'text' });
        input.value = Array.isArray(val) ? val.join('\n') : val;
        inputs[f.key] = input;
        root.append(el('label', { class: 'ess-field' }, el('span', { text: f.label }), input));
        if (f.hint) root.append(el('small', { class: 'ess-hint', text: f.hint }));
    }
    const popup = new Popup(root, POPUP_TYPE.CONFIRM, '', { okButton, cancelButton: 'Cancel', wide: true, allowVerticalScrolling: true });
    if ((await popup.show()) !== POPUP_RESULT.AFFIRMATIVE) return null;
    const out = {};
    for (const f of fields) {
        const v = inputs[f.key].value;
        out[f.key] = f.type === 'lines' ? v.split('\n').map(x => x.trim()).filter(Boolean) : v.trim();
    }
    return out;
}

/** Info popup with a single Close button. `build()` returns the root element. */
async function infoPopup(root) {
    const { Popup, POPUP_TYPE } = popupParts();
    await new Popup(root, POPUP_TYPE.TEXT, '', { okButton: 'Close', wide: true, large: true, allowVerticalScrolling: true }).show();
}

/** Editable JSON popup; re-opens with the user's text preserved when validation fails. */
async function jsonEditPopup({ title, text, onSave, extraTop }) {
    const { Popup, POPUP_TYPE, POPUP_RESULT } = popupParts();
    let current = text;
    for (;;) {
        const ta = el('textarea', { class: 'text_pole ess-json', rows: 22, spellcheck: 'false' });
        ta.value = current;
        const root = el('div', { class: 'ess-form' }, el('h3', { text: title }), extraTop?.(ta), ta);
        const res = await new Popup(root, POPUP_TYPE.CONFIRM, '', { okButton: 'Save', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true }).show();
        current = ta.value;
        if (res !== POPUP_RESULT.AFFIRMATIVE) return false;
        try { await onSave(current); return true; }
        catch (e) {
            const detail = e instanceof store.StateValidationError ? e.errors.slice(0, 5).join('\n') : String(e?.message ?? e);
            toast('error', `Save/edit failed — check the persistence status; export any in-memory changes.\n${detail}`);
        }
    }
}

const confirmBox = (title, text) => { const { Popup, POPUP_RESULT } = popupParts(); return Popup.show.confirm(title, text).then(r => r === POPUP_RESULT.AFFIRMATIVE); };

function download(filename, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = el('a', { href: url, download: filename });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ───────────────────────────── field definitions ─────────────────────────────
const statusOpts = (arr) => arr.map(v => ({ value: v, label: v }));
const ARC_FORM = [
    { key: 'title', label: 'Title' },
    { key: 'status', label: 'Status', type: 'select', options: statusOpts(ENUMS.arcStatus) },
    { key: 'summary', label: 'Summary', type: 'textarea' },
    { key: 'stakes', label: 'Stakes' },
    { key: 'immediate_objective', label: 'Immediate objective' },
    { key: 'completed_beats', label: 'Completed beats (one per line)', type: 'lines', rows: 4, hint: 'Record what has happened. Reconciliation appends here too.' },
];
const THREAD_FORM = (arcs) => [
    { key: 'title', label: 'Title' },
    { key: 'summary', label: 'Summary', type: 'textarea' },
    { key: 'status', label: 'Status', type: 'select', options: statusOpts(ENUMS.threadStatus) },
    { key: 'arc_id', label: 'Linked arc (optional)', type: 'select', options: [{ value: '', label: '— none —' }, ...arcs.filter(a => a.status !== 'archived').map(a => ({ value: a.id, label: a.title }))] },
    { key: 'resolution', label: 'Resolution note' },
];
// ───────────────────────────── actions invoked by the panel ─────────────────────────────
async function doInit() {
    const key = store.chatKey();
    const v = await formPopup('Initialise Story State for this chat', [
        { key: 'name', label: 'Protagonist name (player-controlled)', hint: 'The extension will never write this character’s thoughts, feelings, choices or consent.' },
        { key: 'title', label: 'Series title (optional)' },
        { key: 'series_objective', label: 'Series objective (optional)', type: 'textarea' },
    ], { name: 'Dragon' }, { okButton: 'Initialise' });
    if (!v) return;
    if (key !== store.chatKey()) throw new Error('Chat changed; initialization cancelled.');
    await store.initMeta(v.name || 'Dragon');
    await A.editSeriesBible({ protagonist_name: v.name || 'Dragon', title: v.title, series_objective: v.series_objective });
    toast('success', 'Story State initialised for this chat.');
}

async function doEditArc(id) {
    const s = store.getState();
    const arc = id ? s.arcs.find(a => a.id === id) : null;
    const v = await formPopup(arc ? 'Edit arc' : 'New arc', ARC_FORM, arc ?? { status: 'planned', completed_beats: [] });
    if (!v) return;
    if (arc) await A.updateArc(id, v); else await A.addArc(v);
}
async function doEditThread(id) {
    const s = store.getState();
    const t = id ? s.threads.find(x => x.id === id) : null;
    const v = await formPopup(t ? 'Edit thread' : 'New thread', THREAD_FORM(s.arcs), t ?? { status: 'active', arc_id: '' });
    if (!v) return;
    v.arc_id = v.arc_id || null;
    if (t) await A.updateThread(id, v); else await A.addThread(v);
}
async function doResolveThread(id) {
    const t = store.getState().threads.find(x => x.id === id);
    const v = await formPopup(`Resolve: ${t?.title ?? 'thread'}`, [{ key: 'resolution', label: 'How was it resolved? (optional, record only what happened)' }], {}, { okButton: 'Resolve' });
    if (v) await A.resolveThread(id, v.resolution);
}

async function openArcsManager() {
    const list = el('div', { class: 'ess-list' });
    const render = () => {
        list.replaceChildren();
        const s = store.getState();
        if (!s.arcs.length) list.append(el('i', { text: 'No arcs yet.' }));
        for (const a of s.arcs) {
            const isMain = s.main_arc_id === a.id;
            list.append(el('div', { class: `ess-row${a.status === 'archived' ? ' ess-dim' : ''}` },
                el('div', { class: 'ess-row-main' },
                    el('b', { text: `${isMain ? '★ ' : ''}${a.title}` }), el('span', { class: 'ess-chip', text: a.status }),
                    a.immediate_objective && el('div', { class: 'ess-sub', text: `Now: ${a.immediate_objective}` })),
                el('div', { class: 'ess-row-btns' },
                    btn('Edit', 'x', { onclick: () => safe(async () => { await doEditArc(a.id); render(); }) }),
                    !isMain && a.status !== 'archived' && btn('Make main', 'x', { onclick: () => safe(async () => { await A.setMainArc(a.id); render(); }) }),
                    a.status === 'archived'
                        ? btn('Restore', 'x', { onclick: () => safe(async () => { await A.unarchiveArc(a.id); render(); }) })
                        : btn('Archive', 'x', { onclick: () => safe(async () => { if (await confirmBox('Archive arc', `Archive “${a.title}”? It stops being injected. Restorable.`)) { await A.archiveArc(a.id); render(); } }) }))));
        }
    };
    render();
    await infoPopup(el('div', { class: 'ess-form' }, el('h3', { text: 'Arcs' }),
        btn('＋ New arc', 'x', { onclick: () => safe(async () => { await doEditArc(null); render(); }) }), list));
}

async function openThreadsManager() {
    const list = el('div', { class: 'ess-list' });
    const render = () => {
        list.replaceChildren();
        const s = store.getState();
        if (!s.threads.length) list.append(el('i', { text: 'No threads yet.' }));
        for (const t of s.threads) {
            list.append(el('div', { class: `ess-row${t.status === 'resolved' ? ' ess-dim' : ''}` },
                el('div', { class: 'ess-row-main' }, el('b', { text: t.title }), el('span', { class: 'ess-chip', text: t.status }), t.origin === 'auto' && el('span', { class: 'ess-chip', text: 'auto' }),
                    t.summary && el('div', { class: 'ess-sub', text: t.summary })),
                el('div', { class: 'ess-row-btns' },
                    btn('Edit', 'x', { onclick: () => safe(async () => { await doEditThread(t.id); render(); }) }),
                    t.status === 'resolved'
                        ? btn('Reopen', 'x', { onclick: () => safe(async () => { await A.reopenThread(t.id); render(); }) })
                        : btn('Resolve', 'x', { onclick: () => safe(async () => { await doResolveThread(t.id); render(); }) }))));
        }
    };
    render();
    await infoPopup(el('div', { class: 'ess-form' }, el('h3', { text: 'Threads' }),
        btn('＋ New thread', 'x', { onclick: () => safe(async () => { await doEditThread(null); render(); }) }), list));
}

async function openSnapshots() {
    const list = el('div', { class: 'ess-list' });
    const render = () => {
        list.replaceChildren();
        const snaps = [...store.getMeta().snapshots].reverse();
        if (!snaps.length) list.append(el('i', { text: 'No snapshots yet. One is created before every change.' }));
        for (const s of snaps) {
            list.append(el('div', { class: `ess-row${s.discarded ? ' ess-dim' : ''}` },
                el('div', { class: 'ess-row-main' }, el('b', { text: s.label }), el('div', { class: 'ess-sub', text: `${new Date(s.ts).toLocaleString()} · revision ${s.revision} · ${s.reason}${s.discarded ? ' · auto-discarded state' : ''} · covers up to #${s.state.covered.index}` })),
                el('div', { class: 'ess-row-btns' },
                    btn('Restore', 'x', { onclick: () => safe(async () => { if (await confirmBox('Restore snapshot', `Restore “${s.label}”? The current state is snapshotted first, so this can be undone.`)) { await A.restoreSnapshot(s.id); toast('success', 'Snapshot restored.'); render(); } }) }),
                    btn('Delete', 'x', { onclick: () => safe(async () => { await store.deleteSnapshot(s.id); render(); }) }))));
        }
    };
    render();
    await infoPopup(el('div', { class: 'ess-form' }, el('h3', { text: 'Snapshots' }), list));
}

async function openSectionEditor() {
    const sel = el('select', { class: 'text_pole' }, ['(whole state)', ...A.EDITABLE_SECTIONS].map(k => el('option', { value: k, text: k })));
    let key = '(whole state)';
    const textFor = (k) => (k === '(whole state)' ? A.stateToEditorText() : A.sectionToText(k));
    await jsonEditPopup({
        title: 'Edit state (JSON)',
        text: textFor(key),
        extraTop: (ta) => {
            sel.onchange = () => { key = sel.value; ta.value = textFor(key); };
            return el('label', { class: 'ess-field' }, el('span', { text: 'Section' }), sel);
        },
        onSave: (t) => (key === '(whole state)' ? A.applyEditorText(t) : A.editSection(key, t)),
    });
}

async function openImportExport() {
    const meta = store.getMeta();
    const key = store.chatKey();
    const fileInput = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
    fileInput.addEventListener('change', () => safe(async () => {
        const f = fileInput.files?.[0]; if (!f) return;
        const text = await f.text();
        if (key !== store.chatKey()) throw new Error('Chat changed; import cancelled.');
        const r = await A.importFromText(text);
        toast('success', `Imported. Consistency check: ${r.consistency}.`);
    }));
    const root = el('div', { class: 'ess-form' }, el('h3', { text: 'Import / Export' }),
        el('p', { class: 'ess-hint', text: 'Exports contain the structured state (and optionally snapshots). Imports are migrated and validated before anything is changed; the current state is snapshotted first.' }),
        el('div', { class: 'ess-row-btns ess-wrap' },
            meta && btn('Download export', 'x', { onclick: () => safe(async () => { download(`essentia-story-state-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(A.buildExport({ includeSnapshots: true }), null, 2)); }) }),
            meta && btn('Download (no snapshots)', 'x', { onclick: () => safe(async () => { download(`essentia-story-state-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(A.buildExport({ includeSnapshots: false }), null, 2)); }) }),
            meta && btn('Copy JSON', 'x', { onclick: () => safe(async () => { await navigator.clipboard.writeText(JSON.stringify(A.buildExport(), null, 2)); toast('success', 'Copied.'); }) }),
            btn('Import file…', 'x', { onclick: () => fileInput.click() }),
            btn('Import pasted JSON…', 'x', { onclick: () => safe(async () => { await jsonEditPopup({ title: 'Paste exported JSON', text: '', onSave: async (t) => { const r = await A.importFromText(t); toast('success', `Imported. Consistency check: ${r.consistency}.`); } }); }) }),
            getCtx().chatMetadata?.main_chat && btn('Import from parent chat', 'x', { onclick: () => safe(async () => {
                const env = await store.fetchParentEnvelope();
                const r = await store.importEnvelope(env, { adoptSnapshots: true, label: 'Import from parent chat' });
                toast('success', `Imported from parent chat. Consistency check: ${r.consistency} (state is matched to this branch point automatically).`);
            }) })),
        fileInput);
    void meta;
    await infoPopup(root);
}

async function openDebug() {
    const d = getDebug();
    const ta = (text, rows = 10) => { const t = el('textarea', { class: 'text_pole ess-json', rows, readonly: true, spellcheck: 'false' }); t.value = text; return t; };
    const inj = d.lastInjection;
    const rec = d.lastReconcile;
    const slim = rec ? { ...rec, prompt: undefined, raw: undefined } : null;
    await infoPopup(el('div', { class: 'ess-form' }, el('h3', { text: 'Debug' }),
        el('h4', { text: inj ? `Last injection — ${inj.injected ? `${inj.chars ?? inj.stats?.chars} chars via ${inj.method}, revision ${inj.revision}` : `none (${inj.reason})`} · ${inj.time ?? ''} · type ${inj.type}` : 'Last injection — none yet (run a generation)' }),
        ta(inj?.text ?? '(nothing injected)', 14),
        inj?.stats && el('small', { class: 'ess-hint', text: `Budget ${inj.stats.budget}, omitted lines ${inj.stats.omitted}, sections: ${JSON.stringify(inj.stats.sections)}` }),
        el('h4', { text: 'Latest state-update result' }), ta(slim ? JSON.stringify(slim, null, 2) : '(no update attempted yet)', 12),
        el('h4', { text: 'Raw model output (latest update)' }), ta(rec?.raw ?? '', 8),
        el('h4', { text: 'Prompt sent for the latest update' }), ta(rec?.prompt ?? '', 8),
        el('h4', { text: 'Event log' }), ta(d.log.map(l => `${l.t.slice(11, 19)} ${l.level.toUpperCase()} ${l.message}`).join('\n'), 8)));
}

// ───────────────────────────── floating compact panel ─────────────────────────────
let panel, bodyEl, statusEl;

function chip(text, cls = '') { return el('span', { class: `ess-chip ${cls}`, text }); }
function section(title, ...kids) { return el('div', { class: 'ess-sec' }, el('div', { class: 'ess-sec-title', text: title }), ...kids); }

function renderBody() {
    bodyEl.replaceChildren();
    const meta = store.getMeta();
    const err = store.getLoadError();
    const storage = store.getPersistenceStatus();
    bodyEl.append(el('div', { class: 'ess-foot', text: `v${EXT_VERSION} · ${storage.avatar || 'No character'} · ${storage.id || 'No chat'}` }));
    if (meta) bodyEl.append(el('div', { class: storage.text.startsWith('SAVE NOT VERIFIED') ? 'ess-warn' : 'ess-foot', text: storage.text }));
    if (err) { bodyEl.append(el('div', { class: 'ess-warn', text: `Stored state unreadable (left untouched): ${err}` })); return; }
    if (!meta) {
        bodyEl.append(el('p', { class: 'ess-sub', text: 'This chat has no Story State. State is stored per chat and is never shared between chats or branches.' }),
            btn('Initialise for this chat', 'init'), btn('Import/Export', 'io'));
        if (getCtx().chatMetadata?.main_chat) bodyEl.append(btn('Import from parent chat', 'import-parent'));
        return;
    }
    const s = meta.state;
    const settings = getSettings();
    if (meta.needs_review) bodyEl.append(el('div', { class: 'ess-warn' }, 'State needs review (chat changed or state was copied). ', btn('Dismiss', 'dismiss-review')));
    if (meta.last_result?.status === 'error') bodyEl.append(el('div', { class: 'ess-warn', text: `Last update failed — previous state kept: ${meta.last_result.summary}` }));

    const main = s.arcs.find(a => a.id === s.main_arc_id);
    bodyEl.append(section('Series objective', el('div', { text: s.series_bible.series_objective || '—' })));
    bodyEl.append(section('Active arc', main
        ? el('div', {}, el('b', { text: main.title }), ' ', chip(main.status),
            el('div', { class: 'ess-sub', text: `Immediate: ${main.immediate_objective || '—'}` }),
            el('div', { class: 'ess-row-btns' }, btn('Edit', 'edit-arc', { 'data-id': main.id }), btn('Archive', 'archive-arc', { 'data-id': main.id })))
        : el('i', { text: 'No main arc set.' })));
    if (s.current_situation) bodyEl.append(section('Now', el('div', { class: 'ess-sub', text: s.current_situation })));

    const threads = s.threads.filter(t => t.status === 'active');
    bodyEl.append(section(`Active threads (${threads.length})`, ...threads.slice(0, 6).map(t =>
        el('div', { class: 'ess-line' }, el('span', { text: `• ${t.title}` }), btn('Resolve', 'resolve-thread', { 'data-id': t.id }))),
        threads.length > 6 && el('i', { class: 'ess-sub', text: `+${threads.length - 6} more (Threads…)` })));

    const chars = s.character_arcs.filter(c => c.status === 'active');
    if (chars.length) bodyEl.append(section('Character arcs', ...chars.slice(0, 5).map(c => el('div', { class: 'ess-line', text: `• ${c.name}${c.current_state ? ` — ${clip(c.current_state, 70)}` : ''}` }))));

    const her = s.heroines.filter(h => h.status === 'active');
    if (her.length) bodyEl.append(section('Harem state', ...her.slice(0, 8).map(h => el('div', { class: 'ess-line', text: `• ${h.name}${h.stage ? ` — ${h.stage}` : ''}${h.open_tension ? ` (tension: ${clip(h.open_tension, 50)})` : ''}` }))));

    const pr = s.progression;
    if (pr.rank || pr.summary || pr.abilities.length) bodyEl.append(section('Progression', el('div', { class: 'ess-sub', text: [pr.rank, clip(pr.summary, 120)].filter(Boolean).join(' — ') || '—' }),
        pr.abilities.length && el('div', { class: 'ess-sub', text: `Abilities: ${pr.abilities.slice(-6).join(', ')}` })));

    const unv = s.continuity.filter(e => e.status === 'active' && e.kind !== 'fact').length;
    bodyEl.append(el('div', { class: 'ess-foot' },
        `rev ${s.revision} · ${plural(s.continuity.filter(e => e.status === 'active' && e.kind === 'fact').length, 'fact')} · ${plural(unv, 'unverified item')} · covers ≤ #${s.covered.index}`,
        meta.last_result && ` · last update: ${meta.last_result.status} ${new Date(meta.last_result.time).toLocaleTimeString()}`));

    bodyEl.append(el('div', { class: 'ess-row-btns ess-wrap' },
        btn('Arcs', 'arcs'), btn('Threads', 'threads'), btn('Edit…', 'edit'), btn('Snapshots', 'snaps'), btn('Import/Export', 'io'), settings.debug && btn('Debug', 'debug')));
    bodyEl.append(el('div', { class: 'ess-toggles' },
        el('label', { class: 'checkbox_label' }, el('input', { type: 'checkbox', 'data-act': 'toggle-enabled', checked: meta.config.enabled !== false }), 'Inject in this chat'),
        el('label', { class: 'checkbox_label' }, el('input', { type: 'checkbox', 'data-act': 'toggle-auto', checked: meta.config.autoReconcile !== false }), 'Auto-update every'),
        el('input', { class: 'text_pole ess-num', type: 'number', min: 1, max: 50, value: meta.config.interval ?? settings.interval, 'data-act': 'interval' }), 'replies'));
    if (settings.debug && getDebug().lastInjection) {
        const i = getDebug().lastInjection;
        bodyEl.append(el('div', { class: 'ess-foot', text: `debug: ${i.injected ? `injected ${i.chars ?? i.stats?.chars} chars (rev ${i.revision})` : `not injected (${i.reason})`}` }));
    }
}

function renderStatus() {
    if (!statusEl) return;
    const meta = store.getMeta();
    statusEl.textContent = isReconciling() ? 'updating…' : (meta ? (store.isActive() ? 'on' : 'off') : 'not set up');
}

export function refreshPanel() {
    if (!panel) return;
    renderStatus();
    if (!getSettings().panelCollapsed) renderBody();
}

function onPanelClick(ev) {
    const t = ev.target.closest('[data-act]');
    if (!t || t.tagName === 'INPUT') return;
    const id = t.getAttribute('data-id');
    const act = t.getAttribute('data-act');
    safe(async () => {
        switch (act) {
            case 'update': await runReconcile({ manual: true }); break;
            case 'init': await doInit(); break;
            case 'import-parent': {
                const env = await store.fetchParentEnvelope();
                const r = await store.importEnvelope(env, { adoptSnapshots: true, label: 'Import from parent chat' });
                toast('success', `Imported from parent chat. Consistency check: ${r.consistency}.`); break;
            }
            case 'dismiss-review': await store.setNeedsReview(false); break;
            case 'edit-arc': await doEditArc(id); break;
            case 'archive-arc': if (await confirmBox('Archive arc', 'Archive this arc? It stops being injected and can be restored from Arcs.')) await A.archiveArc(id); break;
            case 'resolve-thread': await doResolveThread(id); break;
            case 'arcs': await openArcsManager(); break;
            case 'threads': await openThreadsManager(); break;
            case 'edit': await openSectionEditor(); break;
            case 'snaps': await openSnapshots(); break;
            case 'io': await openImportExport(); break;
            case 'debug': await openDebug(); break;
            case 'close': setPanelOpen(false); break;
            case 'collapse': getSettings().panelCollapsed = !getSettings().panelCollapsed; saveSettings(); applyCollapse(); refreshPanel(); break;
            default: break;
        }
    });
}
function onPanelChange(ev) {
    const t = ev.target.closest('[data-act]');
    if (!t) return;
    safe(async () => {
        const act = t.getAttribute('data-act');
        if (act === 'toggle-enabled') await store.setConfig({ enabled: t.checked });
        else if (act === 'toggle-auto') await store.setConfig({ autoReconcile: t.checked });
        else if (act === 'interval') { const n = Math.max(1, Math.min(50, parseInt(t.value, 10) || 3)); await store.setConfig({ interval: n }); }
    });
}

function applyCollapse() { panel.classList.toggle('ess-collapsed', !!getSettings().panelCollapsed); }
export function setPanelOpen(open) {
    const s = getSettings(); s.panelOpen = !!open; saveSettings();
    panel.style.display = open ? '' : 'none';
    if (open) refreshPanel();
}
export const togglePanel = () => setPanelOpen(getSettings().panelOpen !== true);

function buildPanel() {
    statusEl = el('span', { class: 'ess-chip', text: '' });
    bodyEl = el('div', { class: 'ess-body' });
    panel = el('div', { id: 'essentia-panel', class: 'ess-panel', style: 'display:none' },
        el('div', { class: 'ess-head' }, el('b', { text: 'Story Architecture' }), statusEl,
            el('span', { class: 'ess-spacer' }),
            btn('↻ Update', 'update', { title: 'Reconcile recent chat events into the state now' }),
            btn('—', 'collapse', { title: 'Collapse' }), btn('✕', 'close', { title: 'Close' })),
        bodyEl);
    panel.addEventListener('click', onPanelClick);
    panel.addEventListener('change', onPanelChange);
    document.body.append(panel);
    applyCollapse();
}

// ───────────────────────────── settings drawer ─────────────────────────────
function buildSettingsDrawer() {
    const s = getSettings();
    const bind = (key, input, parse = (v) => v) => {
        if (input.type === 'checkbox') input.checked = !!s[key]; else input.value = s[key];
        input.addEventListener('change', () => { s[key] = input.type === 'checkbox' ? input.checked : parse(input.value); saveSettings(); if (key === 'debug') { setDebugConsole(s.debug); refreshPanel(); } });
        return input;
    };
    const num = (key, min, max) => bind(key, el('input', { class: 'text_pole', type: 'number', min, max }), v => Math.max(min, Math.min(max, parseInt(v, 10) || min)));
    const sel = (key, opts) => bind(key, el('select', { class: 'text_pole' }, opts.map(([v, l]) => el('option', { value: v, text: l }))));
    const chk = (key) => bind(key, el('input', { type: 'checkbox' }));
    const row = (label, input, hint) => el('label', { class: 'ess-field' }, el('span', { text: label }), input, hint && el('small', { class: 'ess-hint', text: hint }));
    const crow = (label, input, hint) => el('label', { class: 'checkbox_label' }, input, el('span', { text: label }), hint && el('small', { class: 'ess-hint', text: ` — ${hint}` }));

    return el('div', { class: 'essentia-settings' },
        el('div', { class: 'inline-drawer' },
            el('div', { class: 'inline-drawer-toggle inline-drawer-header' }, el('b', { text: `${EXT_NAME} v${EXT_VERSION}` }), el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
            el('div', { class: 'inline-drawer-content' },
                el('p', { class: 'ess-hint', text: 'Story state is stored per chat. A browser journal and bounded account recovery copy protect against failed chat-metadata saves.' }),
                el('div', { class: 'ess-row-btns ess-wrap' }, btn('Toggle panel', 'x', { onclick: togglePanel })),
                crow('Extension enabled', chk('masterEnabled')),
                row('Default auto-update interval (AI replies)', num('interval', 1, 50)),
                row('Injection position', sel('injectPosition', [['in_chat', 'In chat (at depth)'], ['in_prompt', 'After main prompt'], ['before_prompt', 'Before main prompt']])),
                row('Injection depth (in-chat only)', num('injectDepth', 0, 50)),
                row('Injection role', sel('injectRole', [['system', 'System'], ['user', 'User'], ['assistant', 'Assistant']])),
                row('Max injected characters', num('maxInjectChars', 500, 12000)),
                row('Series Bible rules injected (max)', num('bibleRulesMax', 0, 20), 'The whole bible is never injected.'),
                row('Update method', sel('reconcileMethod', [['quiet', 'Quiet generation (chat context + our prompt)'], ['raw', 'Raw generation (isolated prompt)']])),
                row('Structured output (JSON Schema)', sel('schemaMode', [['auto', 'Auto — portable schema on Chat Completion only'], ['strict', 'Strict variant (OpenAI-style)'], ['off', 'Off — prompt-only JSON']]), 'Output is always validated locally.'),
                row('Update response length (tokens)', num('responseLength', 300, 8000), 'Too low → truncated JSON → update rejected.'),
                row('Max messages per update window', num('windowMaxMessages', 4, 60)),
                row('Per-message character cap in update prompt', num('messageCharCap', 300, 8000)),
                row('Snapshots kept per chat', num('maxSnapshots', 3, 60)),
                crow('Wait for the latest reply to settle before reconciling it', chk('settleLatestReply'), 'avoids stale state after swipes'),
                crow('Agency guard', chk('agencyGuard'), 'drop proposed text asserting the protagonist’s thoughts/feelings/choices'),
                crow('Debug mode', chk('debug'), 'shows injected text and update details')))
    );
}

// ───────────────────────────── mount ─────────────────────────────
export function mountUi() {
    if (document.querySelector('#essentia-panel')) return; // already mounted
    const s = getSettings();
    setDebugConsole(s.debug);
    buildPanel();
    if (s.panelOpen) panel.style.display = '';
    const host = document.querySelector('#extensions_settings2');
    if (host) host.append(buildSettingsDrawer());
    const menu = document.querySelector('#extensionsMenu');
    if (menu) {
        const item = el('div', { id: 'essentia_menu_item', class: 'list-group-item flex-container flexGap5 interactable', tabindex: '0', title: 'Open/close the Story Architecture panel' },
            el('div', { class: 'fa-solid fa-book-atlas extensionsMenuExtensionButton' }), el('span', { text: 'Story Architecture' }));
        item.addEventListener('click', togglePanel);
        menu.append(item);
    }
    store.onChange(refreshPanel);
    refreshPanel();
}
