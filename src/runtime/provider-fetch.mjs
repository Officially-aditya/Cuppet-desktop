import { redactCredentials, sanitizeProviderError } from './credential-sanitization.mjs';
import { inspectProviderRateLimit, providerRetryAfter } from './provider-rate-limit.mjs';

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function assertProviderResponse(response, credentials) {
  if (response?.ok) return;
  const status = Number(response?.status) || 0;
  const retryAt = providerRetryAfter(response?.headers?.get?.('retry-after'));
  let failure;
  try {
    const raw = (await response.text()).trim();
    failure = raw;
    try {
      const payload = JSON.parse(raw);
      failure = payload?.error ?? payload;
    } catch {}
  } catch {}
  throw createProviderResponseError(`Provider request failed (${status})`, failure, credentials, { status, retryAt });
}

export function createProviderResponseError(prefix, upstream, credentials, { status, retryAt } = {}) {
  const detail = typeof upstream === 'string' ? upstream : upstream?.message ?? upstream?.detail ?? upstream?.code ?? upstream?.type;
  const message = redactCredentials(detail, credentials).slice(0, 500);
  const error = new Error(message ? `${prefix}: ${message}` : prefix);
  const code = upstream?.code ?? upstream?.type ?? upstream?.status;
  if (typeof code === 'string') error.code = redactCredentials(code, credentials);
  else if (typeof code === 'number') error.code = code;
  if (status) error.status = status;
  const rateLimit = inspectProviderRateLimit({ status, retryAt, data: upstream });
  if (rateLimit) error.providerRateLimit = { retryAt: rateLimit.retryAt };
  return error;
}

// Keep provider credentials on the configured origin, including when a gateway
// redirects a request. Same-origin redirects retain normal Fetch semantics.
export async function fetchProvider(fetchImpl, input, init = {}) {
  let url = new URL(input);
  const origin = url.origin;
  let options = { ...init, redirect: 'manual' };
  const credentials = { headers: init.headers, query: Object.fromEntries(url.searchParams) };
  try {
    for (let redirects = 0; ; redirects++) {
      options.signal?.throwIfAborted?.();
      const response = await fetchImpl(url.toString(), options);
      if (!REDIRECTS.has(response.status)) return response;
      const location = response.headers?.get?.('location');
      if (!location) return response;
      const next = new URL(location, url);
      await response.body?.cancel?.().catch(() => undefined);
      if (next.origin !== origin || next.username || next.password) {
        const error = new Error('Provider redirect to another origin was blocked. Configure the final provider endpoint in Settings.');
        error.name = 'ProviderConfigurationError';
        throw error;
      }
      if (redirects >= 20) throw new Error('Provider request exceeded the redirect limit.');
      const method = String(options.method || 'GET').toUpperCase();
      if ((response.status === 303 && method !== 'GET' && method !== 'HEAD')
        || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        const headers = new Headers(options.headers);
        for (const name of ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']) headers.delete(name);
        options = { ...options, method: 'GET', body: undefined, headers };
      }
      url = next;
    }
  } catch (error) {
    throw sanitizeProviderError(error, credentials);
  }
}
