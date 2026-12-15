/** util.js — small dependency-free helpers (Node- and browser-safe). */

export function uid(prefix = 'id') {
    const r = Math.random().toString(36).slice(2, 8);
    const t = Date.now().toString(36).slice(-4);
    return `${prefix}_${t}${r}`;
}

/** cyrb53 string hash → 14-char hex. Not cryptographic; used for change detection only. */
export function hashString(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

export function clip(value, max) {
    const s = String(value ?? '');
    return s.length > max ? s.slice(0, Math.max(0, max - 1)).trimEnd() + '…' : s;
}

export function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function clone(v) {
    return structuredClone(v);
}

export function nowIso() {
    return new Date().toISOString();
}

export function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Fingerprint of one chat message for anchor/consistency checks (text + speaker side). */
export function fingerprintMessage(m) {
    if (!m) return null;
    return hashString(`${m.is_user ? 'U' : 'C'}\u0001${m.mes ?? ''}`);
}

/** True if `name` (or its first word, when ≥3 chars) occurs in the lower-cased haystack. */
export function mentions(name, haystackLower) {
    const n = String(name ?? '').trim().toLowerCase();
    if (!n || !haystackLower) return false;
    if (haystackLower.includes(n)) return true;
    const first = n.split(/\s+/)[0];
    return first.length >= 3 && first !== n && new RegExp(`\\b${escapeRegExp(first)}\\b`).test(haystackLower);
}

export function plural(n, one, many = one + 's') {
    return `${n} ${n === 1 ? one : many}`;
}
