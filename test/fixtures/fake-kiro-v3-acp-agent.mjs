import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
const scenario = process.argv[2];
const sessionId = 'kiro-v3-session';
const models = [
  { value: 'kiro/auto', name: 'Kiro Auto' },
  { value: 'kiro/model-b', name: 'Kiro Model B' },
];
let model = 'kiro/auto';
let effort = 'high';

function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function configOptions() {
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: models },
    ...(model === 'kiro/model-b' ? [{
      id: 'effortLevel', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort,
      options: [{ value: 'high', name: 'High' }, { value: 'max', name: 'Max' }],
    }] : []),
  ];
}

function publishConfig(id = sessionId) {
  publishUpdate({ sessionUpdate: 'config_option_update', configOptions: configOptions() }, id);
}

function publishUpdate(update, id = sessionId) {
  write({ method: 'session/update', params: { sessionId: id, update } });
}

function publishSubagentAndCompaction() {
  const agentSubtaskId = 'context-worker';
  const toolCallId = 'context-search';
  publishUpdate({ sessionUpdate: 'tool_call', toolCallId, title: 'Sub-agent: context-gatherer', status: 'in_progress',
    _meta: { kiro: { kind: 'agent-subtask', agentSubtaskId } } });
  publishUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Child thinking' }, _meta: { kiro: { agentSubtaskId } } });
  for (const text of ['<', 'result>Child output</result>']) {
    publishUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, _meta: { kiro: { agentSubtaskId } } });
  }
  publishUpdate({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'summarization_started', agentSubtaskId } } });
  publishUpdate({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: 'Search findings.' });
  publishUpdate({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'summarization_started' } } }, 'unrelated-session');
  publishUpdate({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'summarization_started' } } });
  publishUpdate({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'summarization_completed', conversationSummary: 'Internal checkpoint.' } } });
  publishUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Parent thinking' } });
}

lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      write({ id, result: { protocolVersion: 1, agentCapabilities: { _meta: { kiro: { extensionMethods: ['_kiro/session/delete'] } } } } });
      break;
    case 'session/new':
      publishConfig('unrelated-session');
      if (['early', 'turn-limit', 'compaction'].includes(scenario)) publishConfig();
      write({ id, result: { sessionId, configOptions: [] } });
      if (scenario === 'delayed') setTimeout(publishConfig, 40);
      if (scenario === 'exit') setTimeout(() => process.exit(7), 10);
      break;
    case 'session/set_config_option':
      if (params.configId === 'model') model = params.value;
      else if (params.configId === 'effortLevel') effort = params.value;
      else {
        write({ id, error: { code: -32602, message: 'unsupported config option' } });
        break;
      }
      publishConfig();
      write({ id, result: { configOptions: configOptions() } });
      break;
    case 'session/prompt':
      if (model !== 'kiro/model-b' || effort !== 'max') {
        write({ id, error: { code: -32000, message: 'Kiro model or effort selection was not applied before the prompt' } });
        break;
      }
      if (scenario === 'compaction') publishSubagentAndCompaction();
      publishUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Kiro V3 ready.' } });
      if (scenario === 'turn-limit') {
        publishUpdate({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'context_usage', usagePercentage: 2.4 } } });
        if (params._meta?.kiro?.contextBreakdown === 'summary') {
          publishUpdate({
            sessionUpdate: 'session_info_update',
            _meta: { kiro: { kind: 'turn_completion', contextBreakdown: { window: { sizeTokens: 1_000_000, usagePercentage: 2.4 } } } },
          });
        }
      }
      write({ id, result: { stopReason: scenario === 'turn-limit' ? 'max_turn_requests' : 'end_turn' } });
      break;
    case '_kiro/session/delete':
      if (params.sessionId !== sessionId) write({ id, error: { code: -32602, message: 'wrong session to delete' } });
      else write({ id, result: {} });
      break;
    default:
      write({ id, error: { code: -32601, message: 'method unsupported in Kiro V3' } });
  }
});
