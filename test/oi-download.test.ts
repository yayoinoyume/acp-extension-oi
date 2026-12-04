import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadOiBinary,
  ensureOiBinary,
  oiPlatformKey,
  resolveOiCachePath,
  resolveOiDownloadUrl,
  type FetchLike,
} from '../src/oi-download.js';

const tmps: string[] = [];
afterEach(() => {
  for (const tmp of tmps.splice(0)) rmSync(tmp, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-oi-download-'));
  tmps.push(dir);
  return dir;
}

describe('oi download', () => {
  it('maps supported platforms and rejects darwin x64', () => {
    expect(oiPlatformKey('linux', 'x64')).toBe('linux-x64');
    expect(oiPlatformKey('linux', 'arm64')).toBe('linux-arm64');
    expect(oiPlatformKey('darwin', 'arm64')).toBe('darwin-arm64');
    expect(oiPlatformKey('win32', 'x64')).toBe('win32-x64');
    expect(oiPlatformKey('win32', 'arm64')).toBe('win32-arm64');
    expect(oiPlatformKey('darwin', 'x64')).toBeUndefined();
  });

  it('builds release and mirror URLs', () => {
    expect(resolveOiDownloadUrl('oi-linux-x64', {})).toBe(
      'https://github.com/egoist/oi/releases/download/v0.1.16/oi-linux-x64'
    );
    expect(
      resolveOiDownloadUrl('oi-linux-x64', { OI_DOWNLOAD_BASE_URL: 'https://mirror.example/oi' })
    ).toBe('https://mirror.example/oi/oi-linux-x64');
  });

  it('places cached binaries under XDG_CACHE_HOME', () => {
    expect(resolveOiCachePath('linux-x64', 'oi', { XDG_CACHE_HOME: '/tmp/cache' })).toBe(
      '/tmp/cache/acp-extension-oi/oi/0.1.16/linux-x64/oi'
    );
  });

  it('downloads, verifies, and atomically writes the binary', async () => {
    const dir = tmpDir();
    const dest = path.join(dir, 'oi');
    const bytes = Buffer.from('fake oi binary');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const fetchImpl: FetchLike = async () => new Response(bytes);
    await downloadOiBinary('https://example.test/oi', dest, sha, fetchImpl);
    expect(existsSync(dest)).toBe(true);
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(dest).mode & 0o777).toBe(0o755);
    }
  });

  it('deletes the partial file on checksum mismatch', async () => {
    const dir = tmpDir();
    const dest = path.join(dir, 'oi');
    const fetchImpl: FetchLike = async () => new Response(Buffer.from('bad'));
    await expect(downloadOiBinary('https://example.test/oi', dest, '0'.repeat(64), fetchImpl))
      .rejects.toThrow('SHA-256 mismatch');
    expect(existsSync(dest)).toBe(false);
  });

  it('honors explicit OI_PATH without touching the network', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error('network should not be used');
    };
    await expect(
      ensureOiBinary({ explicitPath: '/custom/oi', fetchImpl })
    ).resolves.toBe('/custom/oi');
  });

  it('reports unsupported platforms clearly', async () => {
    await expect(
      ensureOiBinary({ platform: 'darwin', arch: 'x64', fetchImpl: async () => new Response('') })
    ).rejects.toThrow('No official oi release for darwin/x64');
  });
});
