import { describe, expect, it } from 'vitest';
import { JsonFrameScanner } from '../src/oi-process.js';

describe('JsonFrameScanner', () => {
  it('parses pretty-printed multi-line JSON frames split across arbitrary chunks', () => {
    const scanner = new JsonFrameScanner();
    const multiLine = JSON.stringify(
      {
        jsonrpc: '2.0',
        id: 4,
        result: {
          format: 'oi-checkpoint',
          text: 'string with {braces} and \\"escaped\\" quotes\nand newline',
          events: [{ id: 'e_1' }],
        },
      },
      null,
      2
    );

    const collected: string[] = [];
    // Feed in 7-character slices to exercise incremental cursor state across strings/escapes/braces
    for (let i = 0; i < multiLine.length; i += 7) {
      collected.push(...scanner.push(multiLine.slice(i, i + 7)));
    }
    expect(collected).toHaveLength(1);
    const parsed = JSON.parse(collected[0]!);
    expect(parsed.id).toBe(4);
    expect(parsed.result.text).toContain('{braces}');
  });

  it('handles multiple frames in one chunk and surfaces non-JSON garbage lines', () => {
    const scanner = new JsonFrameScanner();
    const out = scanner.push('{"jsonrpc":"2.0","id":1,"result":{}}\n  {"jsonrpc":"2.0","id":2,"result":{}}\n');
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).id).toBe(1);
    expect(JSON.parse(out[1]!).id).toBe(2);

    const bad = scanner.push('not-json-line\n');
    expect(bad).toEqual(['not-json-line']);
  });
});
