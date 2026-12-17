/**
 * inject.js — builds the compact, delimited "Story State" block and hands it to SillyTavern.
 *
 * Design rules enforced here:
 *  - Only CURRENT state is rendered: no history, no snapshots, no resolved/archived items.
 *  - Only RELEVANT active items: pinned entries and entries whose name appears in the last few
 *    messages are preferred; everything is capped; the whole block has a character budget.
 *  - The whole Series Bible and world lore are never injected: just title, objective, tone and a
 *    few core rules.
 *  - Epistemic status is kept visible: confirmed facts vs rumours / NPC claims / theories / open mysteries.
 *  - Injection uses ST's supported extension-prompt mechanism; chat messages are never modified.
 */
import { PROMPT_KEY, INJECT_POSITION, INJECT_ROLE } from './constants.js';
import { clip, mentions } from './util.js';
import { getCtx } from './ctx.js';
import { supportsNovelMode } from './novel-mode.js';

export const BLOCK_END = '[/STORY STATE]';

// ───────────────────────────── text building (pure) ─────────────────────────────

/** Lower-cased concatenation of the last `n` visible messages — used only for relevance scoring. */
export function recentTextFromChat(chat, n = 6) {
    const msgs = (chat ?? []).filter(m => m && !m.is_system && typeof m.mes === 'string').slice(-n);
    return msgs.map(m => m.mes.slice(0, 1500)).join('\n').toLowerCase();
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/\{\{/g, '{ {').replace(/\[\/?STORY STATE[^\]]*\]/gi, '').trim();

/**
 * @param {object} state validated story state
 * @param {{recentLower?:string, maxChars?:number, rulesMax?:number}} opts
 * @returns {{text:string, stats:{chars:number, budget:number, omitted:number, sections:Record<string,number>}}}
 */
export function buildStoryStateText(state, { recentLower = '', maxChars = 3000, rulesMax = 5, mode = 'conditional' } = {}) {
    const P = clean(state.series_bible.protagonist_name) || 'Dragon';
    const b = state.series_bible;
    const rank = (list, nameOf) => list
        .map((x, i) => ({ x, i, score: (x.pinned ? 3 : 0) + (mentions(nameOf(x), recentLower) ? 2 : 0) }))
        .sort((a, c) => c.score - a.score || a.i - c.i)
        .map(o => o.x);

    const delegation = supportsNovelMode(state);
    const control = delegation
        ? `${mode === 'delegated' ? 'Delegated novel continuation requested. ' : 'Follow V4 control mode: direct unless the latest instruction or native Continue requests delegation. '}`
            + `Explicit player input overrides; on delegated continuation write ordinary nonbinding dialogue/actions and safe next steps for ${P}. Never invent intimate consent, romance decisions or irreversible commitments. This is not a story event. `
        : `${P}'s actions, speech, thoughts, feelings, choices, consent and relationship decisions belong to the player and must never be written for ${P}. `;
    const header = `[STORY STATE — structural continuity reference for the narrator; not story text. Never quote, mention or answer it. Stay consistent with it, but newer valid transcript events override stale details. `
        + control + `Preserve durable arc purpose; distinguish facts, plans, and claims. Do not invent new arcs, quests or events just because of this block.]`;

    // Each section: {key, heading, lines}. Priority = order in this array (also the display order).
    const sections = [];
    const add = (key, heading, lines) => { if (lines.length) sections.push({ key, heading, lines: lines.map(clean).filter(Boolean) }); };

    const seriesLines = [];
    if (b.title || b.series_objective) seriesLines.push(`SERIES: ${b.title || 'Untitled'}${b.series_objective ? ` — objective: ${b.series_objective}` : ''}`);
    if (b.tone) seriesLines.push(`TONE: ${b.tone}`);
    if (b.world_rules.length) seriesLines.push(`CORE RULES: ${b.world_rules.slice(0, rulesMax).join(' | ')}`);
    add('series', null, seriesLines);

    if (state.current_situation) add('now', null, [`NOW: ${state.current_situation}`]);

    const main = state.arcs.find(a => a.id === state.main_arc_id && a.status !== 'archived');
    if (main) {
        const beats = main.completed_beats.slice(-3);
        add('main', null, [`MAIN ARC: ${main.title} [${main.status}]${main.summary ? ` — ${main.summary}` : ''}`
            + `${main.immediate_objective ? ` IMMEDIATE OBJECTIVE: ${main.immediate_objective}` : ''}`
            + `${main.stakes ? ` STAKES: ${main.stakes}` : ''}${beats.length ? ` RECENT BEATS: ${beats.join('; ')}` : ''}`]);
    }
    const others = state.arcs.filter(a => a.status === 'active' && a.id !== state.main_arc_id).slice(0, 3);
    add('arcs', 'OTHER ACTIVE ARCS:', others.map(a => `- ${a.title}${a.immediate_objective ? ` — now: ${a.immediate_objective}` : ''}`));

    const threads = rank(state.threads.filter(t => t.status === 'active'), t => t.title).slice(0, 8);
    add('threads', 'ACTIVE THREADS:', threads.map(t => `- ${t.title}${t.summary ? `: ${t.summary}` : ''}`));

    const heroines = rank(state.heroines.filter(h => h.status === 'active'), h => h.name).slice(0, 8);
    add('heroines', 'HEROINES (relationship state as shown on the page; do not advance it on the player’s behalf):',
        heroines.map(h => `- ${h.name}${h.age ? ` (age ${h.age})` : ' (adult age not established; do not romanticise)'}${h.stage ? ` — ${h.stage}` : ''}${h.summary ? `: ${h.summary}` : ''}`
            + `${h.open_tension ? ` [open tension: ${h.open_tension}]` : ''}${h.dragon_declared ? ` [${P} has declared: ${h.dragon_declared}]` : ''}`));

    const pr = state.progression;
    const prLines = [];
    if (pr.rank || pr.summary) prLines.push(`PROGRESSION: ${[pr.rank, pr.summary].filter(Boolean).join(' — ')}`);
    if (pr.abilities.length) prLines.push(`ABILITIES: ${pr.abilities.slice(-8).join(', ')}`);
    if (pr.milestones.length) prLines.push(`RECENT MILESTONES: ${pr.milestones.slice(-3).join('; ')}`);
    add('progression', null, prLines);

    const chars = rank(state.character_arcs.filter(c => c.status === 'active'), c => c.name).slice(0, 6);
    add('characters', 'CHARACTER ARCS:', chars.map(c => `- ${c.name}${c.role ? ` (${c.role})` : ''}${c.current_state ? `: ${c.current_state}` : ''}${c.summary ? ` — ${c.summary}` : ''}`));

    const active = state.continuity.filter(e => e.status === 'active');
    const facts = rank(active.filter(e => e.kind === 'fact'), e => e.text.split(/[,.;:]/)[0]).slice(0, 8);
    add('facts', 'CONFIRMED CONTINUITY:', facts.map(e => `- ${e.text}`));

    const label = { rumor: 'rumor', theory: 'theory', mystery: 'unresolved mystery' };
    const unv = rank(active.filter(e => e.kind !== 'fact'), e => e.text.split(/[,.;:]/)[0]).slice(0, 6);
    add('unverified', 'UNVERIFIED — not established as fact:', unv.map(e =>
        `- [${e.kind === 'npc_claim' ? `claim${e.source ? ` by ${e.source}` : ''}` : label[e.kind]}] ${e.text}${e.kind === 'rumor' && e.source ? ` (source: ${e.source})` : ''}`));

    const factions = rank(state.factions.filter(f => f.status === 'active'), f => f.name).slice(0, 4);
    add('factions', 'FACTIONS:', factions.map(f => `- ${f.name}${f.goal ? `: goal — ${f.goal}` : ''}${f.stance ? `; stance — ${f.stance}` : ''}`));

    // Priority for the character budget differs from display order: structure first, colour last.
    const priority = delegation ? ['main', 'now', 'progression', 'characters', 'facts', 'series', 'threads', 'unverified', 'heroines', 'factions', 'arcs'] : ['main', 'series', 'now', 'threads', 'heroines', 'progression', 'arcs', 'characters', 'facts', 'unverified', 'factions'];
    let remaining = maxChars - header.length - BLOCK_END.length - 4;
    let omitted = 0;
    const kept = new Map();
    for (const key of priority) {
        const sec = sections.find(s => s.key === key);
        if (!sec) continue;
        const headCost = sec.heading ? sec.heading.length + 1 : 0;
        const lines = [];
        let spent = headCost;
        for (const line of sec.lines) {
            if (spent + line.length + 1 <= remaining) { lines.push(line); spent += line.length + 1; } else omitted++;
        }
        if (lines.length) { kept.set(key, { ...sec, lines }); remaining -= spent; }
    }

    const body = [];
    const counts = {};
    for (const sec of sections) {
        const k = kept.get(sec.key);
        if (!k) continue;
        if (k.heading) body.push(k.heading);
        body.push(...k.lines);
        counts[sec.key] = k.lines.length;
    }
    const text = [header, ...body, BLOCK_END].join('\n');
    return { text, stats: { chars: text.length, budget: maxChars, omitted, sections: counts } };
}

// ───────────────────────────── handing the text to SillyTavern ─────────────────────────────

const POSITIONS = { in_prompt: INJECT_POSITION.IN_PROMPT, in_chat: INJECT_POSITION.IN_CHAT, before_prompt: INJECT_POSITION.BEFORE_PROMPT };
const ROLES = { system: INJECT_ROLE.SYSTEM, user: INJECT_ROLE.USER, assistant: INJECT_ROLE.ASSISTANT };

export function resolveInjectionTarget(settings) {
    return {
        position: POSITIONS[settings.injectPosition] ?? INJECT_POSITION.IN_CHAT,
        depth: Math.max(0, Number(settings.injectDepth) || 0),
        role: ROLES[settings.injectRole] ?? INJECT_ROLE.SYSTEM,
    };
}

export const hasExtensionPromptApi = () => typeof getCtx().setExtensionPrompt === 'function';

/** Register/replace our extension prompt. Supported ST API; does not touch chat messages. */
export function setInjection(text, settings) {
    const ctx = getCtx();
    const { position, depth, role } = resolveInjectionTarget(settings);
    ctx.setExtensionPrompt(PROMPT_KEY, text, position, depth, false, role);
}
export function clearInjection(settings) {
    const ctx = getCtx();
    if (typeof ctx.setExtensionPrompt === 'function') {
        const { position, depth, role } = resolveInjectionTarget(settings);
        ctx.setExtensionPrompt(PROMPT_KEY, '', position, depth, false, role);
    }
}

/**
 * Fallback for hosts without setExtensionPrompt: insert ONE transient message into the interceptor's
 * array. In SillyTavern that array is a per-generation copy of the chat (script.js builds `coreChat`
 * with shallow-copied messages), so the saved chat is untouched. We never mutate existing messages.
 */
export function injectIntoInterceptorChat(chat, text, settings) {
    const { depth } = resolveInjectionTarget(settings);
    const at = Math.max(0, chat.length - depth);
    chat.splice(at, 0, { is_user: false, is_system: false, name: 'System', send_date: Date.now(), mes: text, extra: { essentia_transient: true } });
}

export { clip };
