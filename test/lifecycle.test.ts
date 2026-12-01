import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_ENTRY = path.join(ROOT, 'dist/index.js');
const FAKE_OI = path.join(ROOT, 'test/fixtures/fake-oi-rpc.mjs');

describe('process lifecycle', () => {
  it('exits 0 on stdin EOF and injects OI_NO_UPDATE=1', async () => {
    const child = spawn(process.execPath, [DIST_ENTRY, '--oi-path', FAKE_OI], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = readline.createInterface({ input: child.stdout });
    const firstLine = new Promise<any>((resolve) => {
      rl.once('line', (line) => resolve(JSON.parse(line)));
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`
    );
    const initResp = await firstLine;
    expect(initResp.result.protocolVersion).toBe(1);
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    expect(code).toBe(0);
  });

  it('exits non-zero when upstream oi rpc crashes unexpectedly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-crash-test-'));
    const crashScript = path.join(tmp, 'crash-oi.mjs');
    fs.writeFileSync(crashScript, '#!/usr/bin/env node\nprocess.exit(42);\n');
    fs.chmodSync(crashScript, 0o755);

    try {
      const child = spawn(process.execPath, [DIST_ENTRY, '--oi-path', crashScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
      expect(code).not.toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
