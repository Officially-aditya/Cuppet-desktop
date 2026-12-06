// Address handling for the workspace panel's Browser tab. Only http and https pages are
// loaded there; file:, javascript:, data:, chrome: and other schemes are refused.

export const MAX_BROWSER_URL_LENGTH = 2048;

const BLOCKED_SCHEME = /^(?:javascript|vbscript|data|file|blob|filesystem|chrome|chrome-extension|devtools|view-source|about|ftp|ws|wss|mailto|tel):/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const ADDRESS_HINT = 'Enter a web address, such as localhost:3000.';

/** True for addresses on this machine, which are fine to load over plain http. */
export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function isWebUrl(value) {
  try {
    const url = new URL(String(value ?? ''));
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** https pages, and http pages served from this machine. */
export function isSecureBrowserUrl(value) {
  try {
    const url = new URL(String(value ?? ''));
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
  } catch {
    return false;
  }
}

/**
 * Turns what was typed in the address bar into a URL to load.
 * `3000` and `localhost:3000` become `http://localhost:3000/`; `example.com` becomes `https://example.com/`.
 * Returns `{ url }`, or `{ error }` with a message for the user.
 */
export function normalizeBrowserUrl(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) return { error: 'Enter a web address.' };
  if (text.length > MAX_BROWSER_URL_LENGTH) return { error: 'That address is too long.' };
  if (/\s/.test(text)) return { error: ADDRESS_HINT };

  let candidate;
  if (/^\d{2,5}$/.test(text)) {
    candidate = `http://localhost:${text}`;
  } else if (HAS_SCHEME.test(text)) {
    candidate = text;
  } else if (BLOCKED_SCHEME.test(text)) {
    return { error: 'Only http and https addresses can be opened here.' };
  } else {
    const authority = text.split(/[/?#]/, 1)[0];
    const hasPort = /:\d+$/.test(authority);
    const host = authority.replace(/:\d*$/, '');
    if (!host) return { error: ADDRESS_HINT };
    if (isLoopbackHost(host) || IPV4.test(host) || hasPort) candidate = `http://${text}`;
    else if (host.includes('.')) candidate = `https://${text}`;
    else return { error: ADDRESS_HINT };
  }

  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { error: 'That is not a valid web address.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'Only http and https addresses can be opened here.' };
  if (!url.hostname) return { error: 'That is not a valid web address.' };
  // Dev servers often print 0.0.0.0, which Chromium refuses to load; it means this machine.
  if (url.hostname === '0.0.0.0') url.hostname = 'localhost';
  return { url: url.href };
}
