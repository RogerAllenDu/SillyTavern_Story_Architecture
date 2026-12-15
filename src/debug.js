/**
 * debug.js — in-memory diagnostics: the exact text last injected into the prompt, the latest
 * state-update result, and a small event log. Nothing here is persisted to the chat file
 * (raw model output can be large); only a compact summary is stored in chat metadata.
 */
const LOG_CAP = 80;
const data = { lastInjection: null, lastReconcile: null, log: [] };

export function dbgLog(level, message, extra) {
    data.log.push({ t: new Date().toISOString(), level, message, extra: extra ?? null });
    if (data.log.length > LOG_CAP) data.log.shift();
    if (globalThis.__essentiaDebugConsole) console.debug(`[Essentia] ${message}`, extra ?? '');
}
export function setDebugConsole(on) { globalThis.__essentiaDebugConsole = !!on; }

/** Record exactly what was handed to the prompt builder for the last generation. */
export function recordInjection(rec) { data.lastInjection = { time: new Date().toISOString(), ...rec }; }
/** Record the latest reconcile attempt (success, no-op, skipped or failure). */
export function recordReconcile(rec) { data.lastReconcile = { time: new Date().toISOString(), ...rec }; }
export function getDebug() { return data; }
