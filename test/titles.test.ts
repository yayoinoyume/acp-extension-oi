import { describe, expect, it } from 'vitest';
import { TitleTracker, computeOiPlaceholderTitle } from '../src/titles.js';

describe('titles', () => {
  it('computes UTF-8 safe 80-byte first-line placeholder', () => {
    expect(computeOiPlaceholderTitle('  Fix login bug\nSecond line')).toBe('Fix login bug');
    const longCjk = '测试'.repeat(30); // 180 bytes
    const cut = computeOiPlaceholderTitle(longCjk);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(80);
    expect(cut.includes('\uFFFD')).toBe(false);
  });

  it('classifies first-line placeholder as fallback and subsequent LLM title as generated', () => {
    const tracker = new TitleTracker();
    tracker.recordFirstPrompt('s_1', 'Fix login crash when email is empty\nMore details');

    expect(tracker.classifyTitle('s_1', 'Fix login crash when email is empty')).toEqual({
      title: 'Fix login crash when email is empty',
      titleSource: 'fallback',
    });
    expect(tracker.classifyTitle('s_1', 'Fix login crash on empty email')).toEqual({
      title: 'Fix login crash on empty email',
      titleSource: 'generated',
    });
    expect(tracker.classifyTitle('s_1', '   ')).toBeNull();
  });
});
