// Which browser screenshots a turn shows. Kept free of other renderer imports so Node tests can load it.

/** The fields of a transcript tool item that matter here. */
type ScreenshotSource = {
  type: string;
  status?: string;
  tool?: string;
  executionId?: string;
  imageCount?: number;
  sequence: number;
  imageSequence?: number;
  completedAt?: number;
};

export type ToolScreenshot = { key: string; executionId: string; index: number; tool: string };
export type ScreenshotGroup = {
  type: 'screenshots';
  id: string;
  sequence: number;
  completedAt?: number;
  shots: ToolScreenshot[];
  omitted: number;
};

/** How many screenshots one turn shows. Older ones in the turn are summarised in a note. */
export const MAX_TURN_SCREENSHOTS = 12;

/** Keep each result at its arrival in the activity stream, even if calls finish out of order. */
export function collectToolScreenshots(items: readonly ScreenshotSource[]) {
  const groups: ScreenshotGroup[] = [];
  let total = 0;
  for (const item of items) {
    if (item.type !== 'tool' || item.status !== 'complete' || !item.executionId) continue;
    const count = Number.isSafeInteger(item.imageCount) ? Math.min(Math.max(item.imageCount!, 0), 8) : 0;
    if (!count) continue;
    const shots: ToolScreenshot[] = [];
    for (let index = 0; index < count; index += 1) {
      shots.push({ key: `${item.executionId}:${index}`, executionId: item.executionId, index, tool: item.tool || 'browser' });
    }
    total += count;
    groups.push({ type: 'screenshots', id: `screenshots-${item.executionId}`, sequence: item.imageSequence ?? item.sequence,
      completedAt: item.completedAt, shots, omitted: 0 });
  }
  groups.sort((a, b) => a.sequence - b.sequence);
  let remaining = MAX_TURN_SCREENSHOTS;
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index];
    if (group.shots.length > remaining) group.shots = group.shots.slice(-remaining);
    remaining -= group.shots.length;
    if (!remaining) {
      group.omitted = total - MAX_TURN_SCREENSHOTS;
      groups.splice(0, index);
      break;
    }
  }
  return { groups, total };
}

/** A short caption for a screenshot, from the browserControl tool name, for example "browser_observe" → "Observe". */
export function screenshotCaption(tool: string) {
  const words = String(tool || '').replace(/^browser[_-]?/i, '').replace(/[_-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Screenshot';
}
