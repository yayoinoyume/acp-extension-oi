import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { JsonFrameScanner, resolveOiExecutable } from '../src/oi-process.js';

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

describe('resolveOiExecutable', () => {
  it('allows bare command names via PATH and rejects directory paths', () => {
    expect(resolveOiExecutable('oi', {})).toBe('oi');
    expect(resolveOiExecutable(undefined, { OI_PATH: 'custom-oi' })).toBe('custom-oi');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-bin-test-'));
    try {
      expect(() => resolveOiExecutable(tmp, {})).toThrow(/not executable/i);
      expect(resolveOiExecutable(process.execPath, {})).toBe(process.execPath);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
