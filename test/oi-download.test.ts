import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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

  it('builds release and mirror URLs and rejects unsafe schemes', () => {
    expect(resolveOiDownloadUrl('oi-linux-x64', {})).toBe(
      'https://github.com/egoist/oi/releases/download/v0.1.16/oi-linux-x64'
    );
    expect(
      resolveOiDownloadUrl('oi-linux-x64', { OI_DOWNLOAD_BASE_URL: 'https://mirror.example/oi' })
    ).toBe('https://mirror.example/oi/oi-linux-x64');
    expect(() =>
      resolveOiDownloadUrl('oi-linux-x64', { OI_DOWNLOAD_BASE_URL: 'file:///etc/passwd' })
    ).toThrow(/Unsupported oi download URL scheme/);
    expect(() =>
      resolveOiDownloadUrl('oi-linux-x64', { OI_DOWNLOAD_BASE_URL: '--config=/tmp/evil' })
    ).toThrow(/Invalid oi download URL/);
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
    expect(readdirSync(dir)).toEqual(['oi']);
  });

  it('deletes the partial temp file on checksum mismatch with zero leftovers', async () => {
    const dir = tmpDir();
    const dest = path.join(dir, 'oi');
    const fetchImpl: FetchLike = async () => new Response(Buffer.from('bad'));
    await expect(downloadOiBinary('https://example.test/oi', dest, '0'.repeat(64), fetchImpl))
      .rejects.toThrow('SHA-256 mismatch');
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('enforces maxBytes cap and cleans up temp files on oversized responses', async () => {
    const dir = tmpDir();
    const dest = path.join(dir, 'oi');
    const fetchImpl: FetchLike = async () => new Response(Buffer.alloc(1024, 0x41));
    await expect(
      downloadOiBinary('https://example.test/oi', dest, '0'.repeat(64), fetchImpl, process.env, {
        maxBytes: 128,
      })
    ).rejects.toThrow(/exceeds maximum allowed size/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('aborts mid-stream download and leaves no temp file behind', async () => {
    const dir = tmpDir();
    const dest = path.join(dir, 'oi');
    const controller = new AbortController();

    const fetchImpl: FetchLike = async (_url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(streamCtrl) {
          streamCtrl.enqueue(new Uint8Array([1, 2, 3, 4]));
          // Abort once the first chunk is in flight and temp file is opened
          setTimeout(() => controller.abort(new Error('user cancelled')), 20);
          init?.signal?.addEventListener('abort', () => {
            try {
              streamCtrl.error(init.signal?.reason ?? new Error('aborted'));
            } catch {
              // Ignore if already closed
            }
          });
        },
      });
      return new Response(stream);
    };

    await expect(
      downloadOiBinary('https://example.test/oi', dest, '0'.repeat(64), fetchImpl, process.env, {
        signal: controller.signal,
      })
    ).rejects.toThrow();
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('reuses valid existing destination on concurrent download without rewriting', async () => {
    const dir = tmpDir();
    const dest = path.join(dir, 'oi');
    const bytes = Buffer.from('already valid binary');
    const sha = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(dest, bytes);
    if (process.platform !== 'win32') chmodSync(dest, 0o755);

    const fetchImpl: FetchLike = async () => new Response(bytes);
    await downloadOiBinary('https://example.test/oi', dest, sha, fetchImpl);
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(readdirSync(dir)).toEqual(['oi']);
  });

  it('honors explicit OI_PATH without touching the network', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error('network should not be used');
    };
    await expect(
      ensureOiBinary({ explicitPath: '/custom/oi', fetchImpl })
    ).resolves.toBe('/custom/oi');
    await expect(
      ensureOiBinary({ env: { OI_PATH: '/env/oi' }, fetchImpl })
    ).resolves.toBe('/env/oi');
  });

  it('falls back to PATH for unsupported platforms and download failures', async () => {
    await expect(
      ensureOiBinary({ platform: 'darwin', arch: 'x64', fetchImpl: async () => new Response('') })
    ).resolves.toBe('oi');

    const cacheDir = tmpDir();
    await expect(
      ensureOiBinary({
        platform: 'linux',
        arch: 'x64',
        env: { ACP_EXTENSION_OI_CACHE_DIR: cacheDir },
        fetchImpl: async () => new Response('fail', { status: 503, statusText: 'Unavailable' }),
      })
    ).resolves.toBe('oi');
  });
});
