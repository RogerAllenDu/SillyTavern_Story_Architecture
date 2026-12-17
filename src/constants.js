/**
 * constants.js — shared identifiers, enums, limits and default settings.
 * No SillyTavern imports here so the file can be unit-tested in plain Node.
 */

/** Key used both in extensionSettings (UI preferences only) and in chatMetadata (authoritative live story state). */
export const EXT_ID = 'essentia_story_architecture';
export const EXT_NAME = 'Essentia Story Architecture';
export const EXT_VERSION = '1.2.0';

/** Version of the story-state shape. Bump together with a new entry in migrate.js. */
export const STATE_SCHEMA_VERSION = 1;
/** Version of the per-chat metadata envelope (state + snapshots + config). */
export const META_VERSION = 1;

/** Key of our entry in SillyTavern's extension_prompts table. */
export const PROMPT_KEY = 'essentia_story_state';

/**
 * Numeric values of SillyTavern's extension_prompt_types / extension_prompt_roles.
 * (Taken from public/script.js. getContext() does not expose the enums, so they are
 * mirrored here; if a future ST exposes them we prefer those — see inject.js.)
 */
export const INJECT_POSITION = Object.freeze({ NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 });
export const INJECT_ROLE = Object.freeze({ SYSTEM: 0, USER: 1, ASSISTANT: 2 });

export const ENUMS = Object.freeze({
    arcStatus: ['planned', 'active', 'paused', 'resolved', 'archived'],
    threadStatus: ['active', 'dormant', 'resolved'],
    characterArcStatus: ['active', 'dormant', 'resolved', 'archived'],
    heroineStatus: ['active', 'dormant', 'archived'],
    factionStatus: ['active', 'dormant', 'archived'],
    /** Epistemic status of a continuity entry. */
    continuityKind: ['fact', 'rumor', 'npc_claim', 'theory', 'mystery'],
    continuityStatus: ['active', 'resolved', 'retracted'],
    origin: ['manual', 'auto'],
});

/** Hard size limits. Strings longer than the limit are truncated with a warning. */
export const LIMITS = Object.freeze({
    arcs: 40, threads: 80, characterArcs: 60, heroines: 30, factions: 30, continuity: 200,
    abilities: 30, milestones: 30, completedBeats: 30, worldRules: 20, themes: 12,
    proposalItemsPerSection: 12,
    str: { title: 160, name: 100, short: 160, medium: 400, summary: 800, long: 1500, evidence: 6 },
});

export const DEFAULT_SETTINGS = Object.freeze({
    /** Global master switch. Chats must still be initialised individually. */
    masterEnabled: true,
    /** Default number of exchanges (AI replies) between automatic reconciliations. */
    interval: 3,
    /** 'in_chat' | 'in_prompt' | 'before_prompt' */
    injectPosition: 'in_chat',
    injectDepth: 3,
    /** 'system' | 'user' | 'assistant' */
    injectRole: 'system',
    maxInjectChars: 3000,
    /** How many Series Bible world rules are injected (never the whole bible). */
    bibleRulesMax: 5,
    /** 'quiet' = generateQuietPrompt (default per design brief), 'raw' = generateRaw (isolated prompt). */
    reconcileMethod: 'quiet',
    /** 'auto' = portable JSON Schema on Chat Completion only, 'strict' = strict variant, 'off' = never send a schema. */
    schemaMode: 'auto',
    responseLength: 1800,
    windowMaxMessages: 14,
    messageCharCap: 1600,
    /** Do not reconcile the newest AI reply yet (it may still be swiped/regenerated). */
    settleLatestReply: true,
    /** Drop proposed text that asserts the protagonist's thoughts/feelings/choices/consent. */
    agencyGuard: true,
    maxSnapshots: 15,
    debug: false,
    /** UI-only: floating panel visibility. */
    panelOpen: false,
    panelCollapsed: false,
});
