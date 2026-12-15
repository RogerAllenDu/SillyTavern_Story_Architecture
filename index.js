/**
 * Essentia Story Architecture — entry point.
 * Wires SillyTavern events to the modules in ./src. All logic lives in src/*; this file only registers hooks.
 *
 * Verified against SillyTavern's own source (staging): getContext() members, generate_interceptor call site
 * (receives a per-generation COPY of the chat), setExtensionPrompt, generateQuietPrompt/generateRaw options,
 * Popup, and the event names below.
 */
import { getCtx, getSettings } from './src/ctx.js';
import { runInterceptor } from './src/interceptor.js';
import { bumpEpoch, getMeta, verifyConsistency, getLoadError, chatKey, isActive, resyncRecovered } from './src/store.js';
import { clearInjection } from './src/inject.js';
import { scheduleAutoReconcile, onGenerationStarted, onGenerationEnded, resetRuntime } from './src/reconcile.js';
import { mountUi, refreshPanel } from './src/ui.js';
import { dbgLog } from './src/debug.js';
import { toast } from './src/ctx.js';

// Referenced by "generate_interceptor" in manifest.json. Signature per ST docs: (chat, contextSize, abort, type).
globalThis.essentiaStoryArchitectureInterceptor = async function (chat, _contextSize, _abort, type) {
    await runInterceptor(chat, type);
};

const guard = (name, fn) => async (...args) => {
    try { await fn(...args); } catch (e) { console.error(`[Essentia] ${name}`, e); dbgLog('error', `${name} handler failed`, String(e)); }
};

let verifyTimer = null;
const hintedBranches = new Set();

/** Debounced consistency check after deletes/edits/swipes. */
function scheduleVerify() {
    clearTimeout(verifyTimer);
    verifyTimer = setTimeout(guard('verify', async () => { await verifyConsistency(); refreshPanel(); }), 400);
}

async function onChatChanged() {
    bumpEpoch();
    resetRuntime();
    clearInjection(getSettings());
    if (getMeta()) { await resyncRecovered(); await verifyConsistency(); }
    else if (!getLoadError() && getCtx().chatMetadata?.main_chat && getSettings().masterEnabled) {
        const key = chatKey();
        if (!hintedBranches.has(key)) {
            hintedBranches.add(key);
            toast('info', 'This branch has no Story State yet (ST does not copy extension data into branches). Open the Story Architecture panel to import it from the parent chat.');
        }
    }
    refreshPanel();
}

(function init() {
    const { eventSource, event_types } = getCtx();
    getSettings();

    eventSource.on(event_types.APP_READY, guard('app_ready', async () => { mountUi(); await onChatChanged(); }));
    // If the extension loads after APP_READY already fired, mount immediately.
    if (document.querySelector('#extensions_settings2') && !document.querySelector('#essentia-panel')) {
        try { mountUi(); void guard('late-app-ready', onChatChanged)(); } catch (e) { console.error('[Essentia] mount failed', e); }
    }

    eventSource.on(event_types.CHAT_CHANGED, guard('chat_changed', onChatChanged));
    eventSource.on(event_types.GENERATION_STARTED, (...a) => onGenerationStarted(...a));
    eventSource.on(event_types.GENERATION_ENDED, () => onGenerationEnded());
    eventSource.on(event_types.GENERATION_STOPPED, () => onGenerationEnded());

    // A finished AI reply → maybe reconcile (after the reply settles). 'first_message' greetings don't count.
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (_id, type) => {
        if (type === 'first_message' || !isActive()) return;
        scheduleAutoReconcile('message-rendered');
    });

    // Anything that can invalidate what the state was derived from.
    for (const ev of [event_types.MESSAGE_DELETED, event_types.MESSAGE_EDITED, event_types.MESSAGE_SWIPED]) {
        if (ev) eventSource.on(ev, scheduleVerify);
    }
    dbgLog('info', 'Essentia Story Architecture loaded.');
})();
