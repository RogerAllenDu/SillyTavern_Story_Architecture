/**
 * interceptor.js — runs on every generation request (manifest `generate_interceptor`).
 *
 * It never aborts generation and never edits chat messages. For normal generations it:
 *   1. verifies the state still matches the chat (rolls back if messages were deleted/edited/swiped),
 *   2. renders the compact Story State and registers it as an extension prompt.
 * For 'quiet' generations (including our own reconciliation) it removes the injection so background
 * jobs are not polluted by — and cannot echo — the block.
 */
import { getSettings } from './ctx.js';
import { getState, isActive, verifyConsistency } from './store.js';
import { isStateEmpty } from './schema.js';
import { buildStoryStateText, recentTextFromChat, setInjection, clearInjection, hasExtensionPromptApi, injectIntoInterceptorChat } from './inject.js';
import { recordInjection, dbgLog } from './debug.js';
import { controlMode } from './novel-mode.js';

export async function runInterceptor(chat, type) {
    const settings = getSettings();
    try {
        if (type === 'quiet') { clearInjection(settings); recordInjection({ type, injected: false, reason: 'quiet generation (injection cleared)' }); return; }
        if (!isActive()) { clearInjection(settings); recordInjection({ type, injected: false, reason: 'extension inactive for this chat' }); return; }

        // For swipe/regenerate the newest reply is about to be replaced: state must not rest on it.
        await verifyConsistency({ excludeLast: type === 'swipe' || type === 'regenerate' });

        const state = getState();
        if (!state || isStateEmpty(state)) { clearInjection(settings); recordInjection({ type, injected: false, reason: 'state is empty' }); return; }

        const { text, stats } = buildStoryStateText(state, {
            recentLower: recentTextFromChat(chat),
            maxChars: Math.max(500, Number(settings.maxInjectChars) || 3000),
            rulesMax: Math.max(0, Number(settings.bibleRulesMax) || 0),
            mode: controlMode(state, chat, type),
        });
        let method;
        if (hasExtensionPromptApi()) { setInjection(text, settings); method = 'extension_prompt'; }
        else { injectIntoInterceptorChat(chat, text, settings); method = 'interceptor_message'; }
        recordInjection({ type, injected: true, method, revision: state.revision, text, stats });
    } catch (e) {
        // Fail open: a bug here must never block or corrupt the user's generation.
        console.error('[Essentia] interceptor error', e);
        dbgLog('error', 'Interceptor error; generation proceeds without Story State.', String(e));
        try { clearInjection(settings); } catch { /* ignore */ }
        recordInjection({ type, injected: false, reason: `error: ${String(e)}` });
    }
}
