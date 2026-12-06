import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** oi release pinned by this adapter. Update together with the SHA table below. */
export const OI_VERSION = '0.1.16';

/** Hard upper bound for a single oi binary download (200 MiB). */
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export interface OiBinaryTarget {
  asset: string;
  binary: string;
  sha256: string;
}

const OI_BINARIES: Record<string, OiBinaryTarget> = {
  'darwin-arm64': {
    asset: 'oi-darwin-arm64',
    binary: 'oi',
    sha256: '414bfe751f8dbfcf7277e529e6208d0b96837dc33bcc2f8e52b4f63e7f900f11',
  },
  'linux-arm64': {
    asset: 'oi-linux-arm64',
    binary: 'oi',
    sha256: 'f586fe75691f31166840b6a1434edb9c32072196b2b4eaf1ed7d7d355cfec0e8',
  },
  'linux-x64': {
    asset: 'oi-linux-x64',
    binary: 'oi',
    sha256: '719fcb461aca13d7a8946721cd26d3dba469d194e3f3b9eba194ba2b4eef0e10',
  },
  'win32-arm64': {
    asset: 'oi-windows-arm64.exe',
    binary: 'oi.exe',
    sha256: '0509e666ae1e6ffce81666d9accc38a1cbe5b57fa373d917f868165aede03c29',
  },
  'win32-x64': {
    asset: 'oi-windows-x64.exe',
    binary: 'oi.exe',
    sha256: 'd5931abd37b7551b066f6ed4c1d5aff2b8f03026f300517e55bd9f51cbff6f77',
  },
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function isErrorCode(err: unknown, ...codes: string[]): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && codes.includes(code);
}

function validateDownloadUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid oi download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported oi download URL scheme: ${parsed.protocol}`);
  }
  return parsed.href;
}

export function oiPlatformKey(
  platform: string = process.platform,
  arch: string = process.arch
): string | undefined {
  const key = `${platform}-${arch}`;
  return key in OI_BINARIES ? key : undefined;
}

export function oiBinaryTarget(
  platform: string = process.platform,
  arch: string = process.arch
): OiBinaryTarget | undefined {
  const key = oiPlatformKey(platform, arch);
  return key ? OI_BINARIES[key] : undefined;
}

export function resolveOiDownloadUrl(asset: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env['OI_DOWNLOAD_BASE_URL']?.trim();
  const url = base
    ? `${base.replace(/\/+$/, '')}/${asset}`
    : `https://github.com/egoist/oi/releases/download/v${OI_VERSION}/${asset}`;
  return validateDownloadUrl(url);
}

export function resolveOiCacheRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform
): string {
  const explicit = env['ACP_EXTENSION_OI_CACHE_DIR']?.trim();
  if (explicit) return explicit;
  const xdg = env['XDG_CACHE_HOME']?.trim();
  if (xdg) return xdg;
  if (platform === 'win32') {
    const local = env['LOCALAPPDATA']?.trim();
    if (local) return local;
  }
  return path.join(homedir(), '.cache');
}

export function resolveOiCachePath(
  platformKey: string,
  binary: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const platform = platformKey.split('-')[0] || process.platform;
  return path.join(
    resolveOiCacheRoot(env, platform),
    'acp-extension-oi',
    'oi',
    OI_VERSION,
    platformKey,
    binary
  );
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' ? reason : 'download aborted');
  err.name = 'AbortError';
  return err;
}

function ensureExecutable(file: string): void {
  if (process.platform === 'win32') return;
  try {
    accessSync(file, fsConstants.X_OK);
    return;
  } catch {
    // Not executable yet; attempt chmod below
  }
  try {
    chmodSync(file, 0o755);
  } catch (err) {
    if (isErrorCode(err, 'EROFS', 'EPERM', 'EACCES')) return;
    throw err;
  }
}

async function downloadWithFetch(
  url: string,
  tmp: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
  maxBytes: number = MAX_DOWNLOAD_BYTES
): Promise<void> {
  if (signal?.aborted) throw makeAbortError(signal);
  const timeoutSignal = AbortSignal.timeout(20_000);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const response = await fetchImpl(url, { redirect: 'follow', signal: combined });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }
  const contentLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`);
  }

  let received = 0;
  const sizeLimiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`));
        return;
      }
      callback(null, chunk);
    },
  });

  const source = response.body
    ? Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream)
    : Readable.from([Buffer.from(await response.arrayBuffer())]);

  await pipeline(source, sizeLimiter, createWriteStream(tmp, { mode: 0o600 }), {
    signal: combined,
  });
}

/**
 * `curl` honors the user's HTTPS_PROXY/HTTP_PROXY settings, unlike Node's
 * fetch in this adapter's standalone process. Returns false only when curl is
 * not installed, so a broken proxy fails fast instead of falling back to a
 * fetch that would also hang.
 */
function downloadWithCurl(
  url: string,
  tmp: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  maxBytes: number = MAX_DOWNLOAD_BYTES
): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(
      'curl',
      [
        '-q',
        '-fsSL',
        '--proto', '=http,https',
        '--proto-redir', '=http,https',
        '--max-filesize', String(maxBytes),
        '--retry', '1',
        '--retry-delay', '1',
        '--retry-max-time', '30',
        '--connect-timeout', '10',
        '--max-time', '20',
        '-o', tmp,
        '--',
        url,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], env }
    );

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4096);
    });

    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already exited
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.once('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === 'ENOENT' || err.code === 'EINVAL' || err.code === 'EPERM') resolve(false);
      else reject(err);
    });
    child.once('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(makeAbortError(signal));
        return;
      }
      if (code === 0) {
        resolve(true);
      } else {
        const status = code !== null ? `code ${code}` : `signal ${exitSignal ?? 'unknown'}`;
        reject(new Error(`curl exited with ${status}${stderr ? `: ${stderr.trim()}` : ''}`));
      }
    });
  });
}

function safeUnlink(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // Never mask a primary error during temp cleanup
  }
}

export interface DownloadOiBinaryOptions {
  signal?: AbortSignal;
  maxBytes?: number;
}

/**
 * Downloads one of the pinned oi release assets, verifies its checksum and
 * writes it atomically. Exported so tests can exercise it without the network.
 *
 * Production uses system curl first because it respects proxy environment
 * variables; the injected fetch implementation keeps tests deterministic.
 */
export async function downloadOiBinary(
  url: string,
  destination: string,
  expectedSha256: string,
  fetchImpl?: FetchLike,
  env: NodeJS.ProcessEnv = process.env,
  options: DownloadOiBinaryOptions = {}
): Promise<void> {
  const safeUrl = validateDownloadUrl(url);
  const expected = expectedSha256.toLowerCase();
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;

  mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const tmp = `${destination}.tmp-${process.pid}-${randomBytes(12).toString('hex')}`;
  try {
    if (fetchImpl) {
      await downloadWithFetch(safeUrl, tmp, fetchImpl, options.signal, maxBytes);
    } else {
      const curled = await downloadWithCurl(safeUrl, tmp, env, options.signal, maxBytes);
      if (!curled) {
        await downloadWithFetch(
          safeUrl,
          tmp,
          globalThis.fetch as FetchLike,
          options.signal,
          maxBytes
        );
      }
    }
    const actual = await sha256File(tmp);
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`);
    }
    if (process.platform !== 'win32') chmodSync(tmp, 0o755);

    if (existsSync(destination)) {
      let existing: string | undefined;
      try {
        existing = await sha256File(destination);
      } catch (err) {
        if (!isErrorCode(err, 'ENOENT')) {
          throw new Error(
            `existing oi is unreadable: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      if (existing === expected) {
        safeUnlink(tmp);
        return;
      }
      if (existing !== undefined) {
        rmSync(destination, { force: true });
      }
    }

    try {
      renameSync(tmp, destination);
    } catch (err) {
      if (isErrorCode(err, 'EPERM', 'EBUSY', 'EEXIST', 'EACCES')) {
        let winner: string | undefined;
        try {
          winner = await sha256File(destination);
        } catch {
          // Re-throw original rename error below
        }
        if (winner === expected) {
          safeUnlink(tmp);
          return;
        }
      }
      throw err;
    }
  } catch (err) {
    safeUnlink(tmp);
    throw err;
  }
}

export interface EnsureOiBinaryOptions {
  explicitPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  platform?: string;
  arch?: string;
  signal?: AbortSignal;
}

/**
 * Returns the oi executable to launch. An explicit `--oi-path` / `OI_PATH`
 * always wins. Otherwise the pinned release is downloaded into the user cache
 * (checksum-verified) and reused on later starts. If the download fails, `oi`
 * on PATH is tried as a last resort.
 */
export async function ensureOiBinary(options: EnsureOiBinaryOptions = {}): Promise<string> {
  if (options.signal?.aborted) throw makeAbortError(options.signal);

  const env = options.env ?? process.env;
  const explicit = options.explicitPath?.trim() || env['OI_PATH']?.trim();
  if (explicit) return explicit;

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const key = oiPlatformKey(platform, arch);
  const target = key ? OI_BINARIES[key] : undefined;
  if (!key || !target) {
    process.stderr.write(
      `acp-extension-oi: no official oi release for ${platform}/${arch}; falling back to "oi" on PATH (set OI_PATH to override).\n`
    );
    return 'oi';
  }

  const destination = resolveOiCachePath(key, target.binary, env);
  if (existsSync(destination)) {
    let actual: string | undefined;
    try {
      actual = await sha256File(destination);
    } catch (err) {
      if (!isErrorCode(err, 'ENOENT')) {
        process.stderr.write(
          `acp-extension-oi: cached oi is unreadable (${err instanceof Error ? err.message : String(err)}); falling back to "oi" on PATH\n`
        );
        return 'oi';
      }
    }
    if (actual === target.sha256) {
      ensureExecutable(destination);
      return destination;
    }
    if (actual !== undefined) {
      try {
        rmSync(destination, { force: true });
      } catch (err) {
        process.stderr.write(
          `acp-extension-oi: cannot replace cached oi (${err instanceof Error ? err.message : String(err)}); falling back to "oi" on PATH\n`
        );
        return 'oi';
      }
    }
  }

  if (options.signal?.aborted) throw makeAbortError(options.signal);

  process.stderr.write(`acp-extension-oi: downloading oi ${OI_VERSION} (${platform}/${arch})...\n`);
  try {
    await downloadOiBinary(
      resolveOiDownloadUrl(target.asset, env),
      destination,
      target.sha256,
      options.fetchImpl,
      env,
      { signal: options.signal }
    );
    return destination;
  } catch (err) {
    if (options.signal?.aborted) throw err;
    process.stderr.write(
      `acp-extension-oi: could not download oi ${OI_VERSION} (${err instanceof Error ? err.message : String(err)}); falling back to "oi" on PATH\n`
    );
    return 'oi';
  }
}
