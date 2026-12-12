import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMaskedBenchmark, nativeMaskingFor } from '../execution/search-masking.mjs';

// Cuppet-managed global Kiro agent for native-tool masking: Kiro's own tools minus its
// in-process search (grep/glob), which would otherwise bypass Cuppet. This is Kiro's
// documented custom-agent configuration; Kiro's system prompt is left unchanged.
export const KIRO_MASK_AGENT = 'cuppet-masked';
export const KIRO_MASK_AGENT_CONFIG = `${JSON.stringify({
  name: KIRO_MASK_AGENT,
  description: 'Managed by Cuppet Desktop. Kiro with its in-process search tools hidden so Cuppet can serve searches.',
  tools: ['*'],
  excludedTools: ['grep_search', 'grep', 'glob'],
}, null, 2)}\n`;

/** Write ~/.kiro/agents/cuppet-masked.json when missing or outdated; false if it cannot be written. */
export async function ensureKiroMaskAgent({ home = homedir() } = {}) {
  const directory = join(home, '.kiro', 'agents');
  const file = join(directory, `${KIRO_MASK_AGENT}.json`);
  try { if (await readFile(file, 'utf8') === KIRO_MASK_AGENT_CONFIG) return true; } catch {}
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(file, KIRO_MASK_AGENT_CONFIG, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Before session/new: make the masking agent available. Benchmarks supply their own workspace agent. */
export async function prepareKiroMaskMode() {
  if (isMaskedBenchmark()) return Boolean(process.env.CUPPET_MASK_KIRO_MODE?.trim());
  if (!nativeMaskingFor('kiro')) return false;
  return ensureKiroMaskAgent();
}

/**
 * After session/new: the mode to select, or null. Product sessions switch only when Kiro lists the
 * agent and the session is still on its default mode; a failed switch is not fatal there.
 */
export function kiroMaskMode(session) {
  if (isMaskedBenchmark()) {
    const modeId = process.env.CUPPET_MASK_KIRO_MODE?.trim();
    return modeId ? { modeId, required: true } : null;
  }
  const modes = session?.modes && typeof session.modes === 'object' ? session.modes : {};
  const available = Array.isArray(modes.availableModes) && modes.availableModes.some((mode) => mode?.id === KIRO_MASK_AGENT);
  if (!available || (modes.currentModeId && modes.currentModeId !== 'vibe')) return null;
  return { modeId: KIRO_MASK_AGENT, required: false };
}
