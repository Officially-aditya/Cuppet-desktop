const ACTIVITY_TYPES = new Set([
  'activity.text.delta',
  'activity.reasoning.delta',
  'activity.tool.opened',
  'activity.tool.updated',
  'activity.tool.closed',
  'activity.plan.updated',
  'activity.permission.requested',
  'activity.permission.resolved',
  'activity.usage',
  'activity.status',
  'activity.warning',
  'activity.error',
]);

export function isProviderActivity(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && ACTIVITY_TYPES.has(value.type));
}

export function providerActivity(type, fields = {}) {
  if (!ACTIVITY_TYPES.has(type)) throw new TypeError(`Unknown provider activity type: ${String(type)}`);
  const source = record(fields);
  const activity = { type, ...source };

  if (type === 'activity.text.delta' || type === 'activity.reasoning.delta') {
    activity.text = requiredDelta(source.text, 'activity text');
  }

  if (type.startsWith('activity.tool.')) {
    activity.callId = requiredText(source.callId, 'tool call id');
    activity.tool = text(source.tool) || 'agent-tool';
    if (source.label !== undefined) activity.label = text(source.label) || activity.tool;
  }

  if (type === 'activity.tool.closed') {
    const status = text(source.status);
    if (!['success', 'error', 'cancelled'].includes(status)) {
      throw new TypeError(`Invalid tool completion status: ${status || '<empty>'}`);
    }
    activity.status = status;
  }

  return Object.freeze(activity);
}

export function activityFromToolRuntimeEvent(event) {
  const source = record(event);
  const type = text(source.type);
  if (type !== 'tool.started' && type !== 'tool.finished') return null;
  const callId = text(source.callId || source.executionId);
  if (!callId) return null;
  const base = {
    callId,
    tool: text(source.tool) || 'agent-tool',
    ...(text(source.executionId) ? { executionId: text(source.executionId) } : {}),
    ...(text(source.argumentsJson) ? { argumentsJson: text(source.argumentsJson) } : {}),
    ...(text(source.message) ? { details: text(source.message) } : {}),
    ...(Array.isArray(source.paths) ? { paths: source.paths.slice(0, 64).map(String) } : {}),
    ...(source.mutation !== undefined ? { mutation: Boolean(source.mutation) } : {}),
    // Screenshots stored for this call, loaded by the transcript through sessions.toolImage.
    ...(Number.isSafeInteger(source.imageCount) && source.imageCount > 0 ? { imageCount: Math.min(source.imageCount, 8) } : {}),
  };
  if (type === 'tool.started') return providerActivity('activity.tool.opened', base);
  return providerActivity('activity.tool.closed', {
    ...base,
    status: source.success === false ? (source.rejected ? 'cancelled' : 'error') : 'success',
  });
}

function requiredDelta(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} is required.`);
  return value;
}

function requiredText(value, label) {
  const result = text(value);
  if (!result) throw new TypeError(`${label} is required.`);
  return result;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
