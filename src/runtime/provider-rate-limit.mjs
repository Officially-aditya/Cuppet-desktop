const RATE_LIMIT_CODES = new Set([
  'ratelimit', 'ratelimiterror', 'ratelimitexceeded', 'usagelimitexceeded', 'toomanyrequests',
  'resourceexhausted', 'throttling', 'throttlingexception', 'userrequestrateexceeded',
]);
const BILLING_CODES = new Set([
  'insufficientquota', 'billinghardlimitreached', 'creditsrequired',
  'workspaceownercreditsdepleted', 'workspacemembercreditsdepleted',
]);
const RATE_LIMIT_TEXT = /\b(?:rate[-_ ]?limit(?:ed|ing)?|too many requests|resource[_ ]exhausted|throttlingexception|user_request_rate_exceeded|(?:requests|tokens) per (?:minute|day)|(?:daily|weekly|usage|message|request) (?:quota|limit) (?:reached|exceeded)|(?:hit|reached|exceeded) (?:your |the |its )?(?:usage|daily|weekly) limit)\b/i;
const NEGATED_LIMIT = /\b(?:no|not a|isn't a) rate[-_ ]?limit\b/i;
const BILLING_TEXT = /\b(?:insufficient[_ ]quota|credits (?:required|depleted|exhausted)|(?:no|out of) credits|billing hard limit|payment required)\b/i;
const HTTP_429 = /\b(?:http(?: status)?|status(?: code)?|(?:code|error)|(?:request|stream) failed)[\s:=(]{1,6}429\b|\b429:?\s+too many requests\b|^429\b/i;
const MAX_TIMESTAMP = 8.64e15;

export function inspectProviderRateLimit(error, now = Date.now()) {
  let limited = false;
  let billing = false;
  let retryAt = null;
  let limitId = null;
  for (const node of errorDetails(error)) {
    const codes = [node.code, node.type, node.errorKind, node.reason, node.status, node.codexErrorInfo, node.errorCode].map(code);
    const status = [node.status, node.statusCode, node.httpStatusCode, node.rpcCode, node.code].map(httpStatus);
    const message = [node.message, node.providerFailure?.diagnostic].filter(value => typeof value === 'string').join('\n');
    const reported = node.providerRateLimit;
    const rateInfo = node.rate_limit_info ?? node.rateLimit;
    billing ||= status.includes(402) || codes.some(value => BILLING_CODES.has(value)) || BILLING_TEXT.test(message);
    // A watchdog's diagnostic lists possible causes. Only a confirmed limit pauses a turn.
    const rateText = node.code !== 'ACP_STALLED' && !status.some(value => value >= 400 && value < 500 && value !== 429)
      && (HTTP_429.test(message) || (RATE_LIMIT_TEXT.test(message) && !NEGATED_LIMIT.test(message)));
    limited ||= Boolean(reported || rateInfo?.status === 'rejected' || node.providerFailure?.category === 'rate_limit'
      || status.includes(429) || codes.some(value => RATE_LIMIT_CODES.has(value)) || rateText);
    limitId ||= identifier(reported?.limitId ?? node.limitId ?? node.meteredLimitId);

    const deadline = Math.max(
      timestamp(reported?.retryAt) ?? 0,
      timestamp(node.retryAt) ?? 0,
      resetTimestamp(node.resetsAt ?? node.resetAt ?? node.resets_at ?? node.reset_at) ?? 0,
      providerRetryAfter(retryAfterHeader(node.headers), now) ?? 0,
      retryDelay(node, now) ?? 0,
    );
    if (deadline) retryAt = Math.max(retryAt ?? 0, deadline);
  }
  return limited && !billing ? { retryAt, limitId } : null;
}

// Persist the absolute time so reopening a chat doesn't start the delay over.
export function providerRetryAfter(value, now = Date.now()) {
  if (typeof value !== 'string') return null;
  const header = value.trim();
  if (/^\d+$/.test(header)) return timestamp(now + Number(header) * 1000);
  return /^[A-Z]{3,9},.* GMT$/i.test(header) ? timestamp(Date.parse(header)) : null;
}

function* errorDetails(error) {
  const pending = [error];
  const seen = new Set();
  for (let index = 0; index < pending.length && index < 32; index++) {
    const node = pending[index];
    if (typeof node === 'string') {
      yield { message: node };
      continue;
    }
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    yield node;
    const info = node.codexErrorInfo;
    pending.push(...[
      node.cause, node.error, node.rpcData, node.data, node.response, node.rate_limit_info, node.rateLimit,
      info?.httpConnectionFailed, info?.responseStreamConnectionFailed, info?.responseStreamDisconnected,
      info?.responseTooManyFailedAttempts,
      ...(Array.isArray(node.details) ? node.details.slice(0, 8).filter(detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo') : []),
    ].filter(Boolean));
  }
}

function retryDelay(node, now) {
  if (Number.isFinite(node.retryAfterMs) && node.retryAfterMs >= 0) return timestamp(now + node.retryAfterMs);
  if (node['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') return null;
  const match = typeof node.retryDelay === 'string' && node.retryDelay.match(/^(\d+(?:\.\d{1,9})?)s$/);
  return match ? timestamp(now + Math.ceil(Number(match[1]) * 1000)) : null;
}

function resetTimestamp(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return timestamp(Date.parse(value));
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1e9) return null;
  return timestamp(value < 1e11 ? value * 1000 : value);
}

function retryAfterHeader(headers) {
  if (typeof headers?.get === 'function') return headers.get('retry-after');
  return headers?.['retry-after'] ?? headers?.['Retry-After'];
}

function httpStatus(value) {
  return typeof value === 'number' || (typeof value === 'string' && /^\d{3}$/.test(value)) ? Number(value) : 0;
}

function timestamp(value) {
  return Number.isFinite(value) && value > 0 && value <= MAX_TIMESTAMP ? Math.ceil(value) : null;
}

function code(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
}

function identifier(value) {
  return typeof value === 'string' && /^[a-z0-9_-]{1,160}$/i.test(value) ? value : null;
}
