import { describe, expect, it } from 'vitest';
import { parseCliArgs } from '../src/index.js';

describe('CLI parsing', () => {
  it('parses --setup without forwarding it to oi rpc', () => {
    expect(parseCliArgs(['--setup'])).toEqual({
      oiPath: undefined,
      oiArgs: [],
      help: false,
      version: false,
      setup: true,
    });
  });

  it('keeps --oi-path and forwarded oi args', () => {
    expect(parseCliArgs(['--oi-path', '/tmp/oi', '--db', '/tmp/db', '--no-net'])).toMatchObject({
      oiPath: '/tmp/oi',
      oiArgs: ['--db', '/tmp/db', '--no-net'],
      setup: false,
    });
  });
});
