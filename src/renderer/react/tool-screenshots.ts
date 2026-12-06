// Which browser screenshots a turn shows. Kept free of other renderer imports so Node tests can load it.

/** The fields of a transcript tool item that matter here. */
type ScreenshotSource = {
  type: string;
  status?: string;
  tool?: string;
  executionId?: string;
  imageCount?: number;
};

export type ToolScreenshot = { key: string; executionId: string; index: number; tool: string };

/** How many screenshots one turn shows. Older ones in the turn are summarised in a note. */
export const MAX_TURN_SCREENSHOTS = 12;

/** Screenshots stored for the completed tool calls of a turn, oldest first. */
export function collectToolScreenshots(items: readonly ScreenshotSource[]): { shots: ToolScreenshot[]; total: number } {
  const all: ToolScreenshot[] = [];
  for (const item of items) {
    if (item.type !== 'tool' || item.status !== 'complete' || !item.executionId) continue;
    const count = Number.isSafeInteger(item.imageCount) ? Math.min(Math.max(item.imageCount!, 0), 8) : 0;
    for (let index = 0; index < count; index += 1) {
      all.push({ key: `${item.executionId}:${index}`, executionId: item.executionId, index, tool: item.tool || 'browser' });
    }
  }
  return { shots: all.slice(-MAX_TURN_SCREENSHOTS), total: all.length };
}

/** A short caption for a screenshot, from the browserControl tool name, for example "browser_observe" → "Observe". */
export function screenshotCaption(tool: string) {
  const words = String(tool || '').replace(/^browser[_-]?/i, '').replace(/[_-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Screenshot';
}
