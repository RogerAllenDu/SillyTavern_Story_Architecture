/**
 * ctx.js — the only place that touches SillyTavern globals for settings/context/toasts.
 * Everything else calls getCtx() lazily (never cache the context or chatMetadata: ST replaces
 * those references when the chat changes — see the "Chat metadata" section of the ST docs).
 */
import { EXT_ID, EXT_NAME, DEFAULT_SETTINGS } from './constants.js';

export const getCtx = () => globalThis.SillyTavern.getContext();

/** Global UI preferences (NOT story state). Merged with defaults so new keys appear after updates. */
export function getSettings() {
    const { extensionSettings } = getCtx();
    const cur = extensionSettings[EXT_ID] ?? (extensionSettings[EXT_ID] = {});
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) if (!Object.hasOwn(cur, k)) cur[k] = v;
    return cur;
}
export function saveSettings() {
    getCtx().saveSettingsDebounced?.();
}

/** Toast helper that degrades to console when toastr is unavailable (tests, early boot). */
export function toast(level, message, title = EXT_NAME) {
    const t = globalThis.toastr;
    if (t && typeof t[level] === 'function') t[level](message, title);
    else console[level === 'error' ? 'error' : 'log'](`[${EXT_NAME}] ${message}`);
}
