export type LodyTitleSource = 'explicit' | 'generated' | 'fallback' | 'unset';
export declare function computeOiPlaceholderTitle(text: string): string;
export declare class TitleTracker {
    private readonly sessions;
    /**
     * Marks a restored/forked session that already has a persisted title so later
     * prompts do not misclassify titles as first-prompt `fallback` placeholders.
     */
    markExistingTitle(sessionId: string, existingTitle: string): void;
    recordFirstPrompt(sessionId: string, promptText: string): void;
    classifyTitle(sessionId: string, title: string): {
        title: string;
        titleSource: LodyTitleSource;
    } | null;
    delete(sessionId: string): void;
}
