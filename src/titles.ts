export type LodyTitleSource = 'explicit' | 'generated' | 'fallback' | 'unset';

const MAX_PLACEHOLDER_BYTES = 80;

export function computeOiPlaceholderTitle(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const nlIdx = trimmed.indexOf('\n');
  const firstLine = (nlIdx >= 0 ? trimmed.slice(0, nlIdx) : trimmed).trim();
  if (!firstLine) return '';
  const buf = Buffer.from(firstLine, 'utf8');
  if (buf.length <= MAX_PLACEHOLDER_BYTES) return firstLine;
  let end = MAX_PLACEHOLDER_BYTES;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8').trim();
}

interface SessionTitleState {
  firstPromptPlaceholder: string | null;
  emittedCount: number;
  lastTitle: string;
}

export class TitleTracker {
  private readonly sessions = new Map<string, SessionTitleState>();

  /**
   * Marks a restored/forked session that already has a persisted title so later
   * prompts do not misclassify titles as first-prompt `fallback` placeholders.
   */
  markExistingTitle(sessionId: string, existingTitle: string): void {
    const trimmed = existingTitle.trim();
    if (!trimmed) return;
    this.sessions.set(sessionId, {
      firstPromptPlaceholder: null,
      emittedCount: 1,
      lastTitle: trimmed,
    });
  }

  recordFirstPrompt(sessionId: string, promptText: string): void {
    const existing = this.sessions.get(sessionId);
    if (existing && (existing.emittedCount > 0 || existing.firstPromptPlaceholder !== null)) return;
    const placeholder = computeOiPlaceholderTitle(promptText);
    if (!placeholder) return;
    this.sessions.set(sessionId, {
      firstPromptPlaceholder: placeholder,
      emittedCount: existing?.emittedCount ?? 0,
      lastTitle: existing?.lastTitle ?? '',
    });
  }

  classifyTitle(sessionId: string, title: string): { title: string; titleSource: LodyTitleSource } | null {
    const trimmed = title.trim();
    if (!trimmed) return null;

    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { firstPromptPlaceholder: null, emittedCount: 0, lastTitle: '' };
      this.sessions.set(sessionId, state);
    }

    let titleSource: LodyTitleSource;
    if (
      state.emittedCount === 0 &&
      state.firstPromptPlaceholder !== null &&
      trimmed === state.firstPromptPlaceholder
    ) {
      titleSource = 'fallback';
    } else {
      titleSource = 'generated';
    }

    state.emittedCount += 1;
    state.lastTitle = trimmed;
    return { title: trimmed, titleSource };
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
