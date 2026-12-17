/** V4-only optional bounded delegation. This marker lives in the per-chat Series Bible notes. */
export const NOVEL_MODE_MARKER = '[ESSENTIA V4 NOVEL MODE]';
export const CONTINUE_COMMAND = '[NOVEL CONTINUE]';
export function supportsNovelMode(state) {
    return String(state?.series_bible?.notes ?? '').includes(NOVEL_MODE_MARKER);
}
export function isContinueCommand(message) {
    return /^(?:\[NOVEL CONTINUE\]|continue|go on|next)[.!]?$/i.test(String(message ?? '').trim());
}
export function controlMode(state, chat, type) {
    if (!supportsNovelMode(state)) return 'direct';
    if (type === 'continue') return 'delegated';
    const last = (chat ?? []).filter(m => m && !m.is_system && typeof m.mes === 'string').at(-1);
    return last?.is_user && isContinueCommand(last.mes) ? 'delegated' : 'conditional';
}
