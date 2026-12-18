// Talks to Supabase's REST API with plain fetch (the public app does not load supabase-js).
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { toRow } from './suggest-core.js';

export const remoteEnabled = () => Boolean(SUPABASE_URL && SUPABASE_KEY);
const base = () => SUPABASE_URL.replace(/\/+$/, '');
const headers = (extra) => ({ apikey: SUPABASE_KEY, 'Content-Type': 'application/json', ...extra });

async function withTimeout(ms, fn) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fn(ctl.signal); } finally { clearTimeout(t); }
}

/** Sends a suggestion. Resolves 'ok', or 'dup' if it was already sent. Throws an Error with a Spanish message. */
export async function sendSuggestion(s) {
  if (!remoteEnabled()) throw new Error('El envío no está configurado.');
  const res = await withTimeout(15000, (signal) => fetch(`${base()}/rest/v1/suggestions`, {
    method: 'POST', signal, headers: headers({ Prefer: 'return=minimal' }), body: JSON.stringify(toRow(s)),
  }));
  if (res.ok) return 'ok';
  if (res.status === 409) return 'dup';
  let msg = '';
  try { msg = (await res.json()).message || ''; } catch { /* ignore */ }
  throw new Error(/pendientes/.test(msg) ? msg : `No pudimos enviarla (error ${res.status}).`);
}

/** Accepted suggestions for everyone (public.accepted_suggestions()). [] when off or on any failure. */
export async function fetchAccepted(ms = 5000) {
  if (!remoteEnabled()) return [];
  try {
    const res = await withTimeout(ms, (signal) => fetch(`${base()}/rest/v1/rpc/accepted_suggestions`, {
      method: 'POST', signal, headers: headers(), body: '{}',
    }));
    if (!res.ok) throw new Error(String(res.status));
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.warn('No se pudieron cargar las sugerencias aceptadas:', err && err.message);
    return [];
  }
}
