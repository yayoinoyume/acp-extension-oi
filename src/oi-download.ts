import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** oi release pinned by this adapter. Update together with the SHA table below. */
export const OI_VERSION = '0.1.16';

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
  if (base) return `${base.replace(/\/+$/, '')}/${asset}`;
  return `https://github.com/egoist/oi/releases/download/v${OI_VERSION}/${asset}`;
}

export function resolveOiCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['ACP_EXTENSION_OI_CACHE_DIR']?.trim();
  if (explicit) return explicit;
  const xdg = env['XDG_CACHE_HOME']?.trim();
  if (xdg) return xdg;
  if (process.platform === 'win32') {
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
  return path.join(resolveOiCacheRoot(env), 'acp-extension-oi', 'oi', OI_VERSION, platformKey, binary);
}

export async function sha256File(file: string): Promise<string> {
  const data = readFileSync(file);
  return createHash('sha256').update(data).digest('hex');
}

function downloadWithFetch(
  url: string,
  tmp: string,
  fetchImpl: FetchLike
): Promise<void> {
  return fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) }).then(
    async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      writeFileSync(tmp, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
    }
  );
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
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(
      'curl',
      [
        '-q',
        '-fsSL',
        '--retry', '1',
        '--retry-delay', '1',
        '--retry-max-time', '30',
        '--connect-timeout', '10',
        '--max-time', '20',
        '-o', tmp,
        url,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], env }
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4096);
    });
    child.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'EINVAL' || err.code === 'EPERM') resolve(false);
      else reject(err);
    });
    child.once('exit', (code) => {
      if (code === 0) resolve(true);
      else reject(new Error(`curl exited with ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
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
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const tmp = `${destination}.tmp-${process.pid}-${randomBytes(12).toString('hex')}`;
  try {
    if (fetchImpl) {
      await downloadWithFetch(url, tmp, fetchImpl);
    } else {
      const curled = await downloadWithCurl(url, tmp, env);
      if (!curled) await downloadWithFetch(url, tmp, globalThis.fetch as FetchLike);
    }
    const actual = createHash('sha256').update(readFileSync(tmp)).digest('hex');
    if (actual !== expectedSha256.toLowerCase()) {
      throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`);
    }
    if (process.platform !== 'win32') chmodSync(tmp, 0o755);
    if (existsSync(destination)) {
      let existing: string;
      try {
        existing = await sha256File(destination);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw new Error(
          `existing oi is unreadable: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (existing === expectedSha256.toLowerCase()) {
        rmSync(tmp, { force: true });
        return;
      }
      rmSync(destination, { force: true });
    }
    renameSync(tmp, destination);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export interface EnsureOiBinaryOptions {
  explicitPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  platform?: string;
  arch?: string;
}

/**
 * Returns the oi executable to launch. An explicit `--oi-path` / `OI_PATH`
 * always wins. Otherwise the pinned release is downloaded into the user cache
 * (checksum-verified) and reused on later starts. If the download fails, `oi`
 * on PATH is tried as a last resort.
 */
export async function ensureOiBinary(options: EnsureOiBinaryOptions = {}): Promise<string> {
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
      process.stderr.write(
        `acp-extension-oi: cached oi is unreadable (${err instanceof Error ? err.message : String(err)}); falling back to "oi" on PATH\n`
      );
      return 'oi';
    }
    if (actual === target.sha256) {
      if (process.platform !== 'win32') chmodSync(destination, 0o755);
      return destination;
    }
    try {
      rmSync(destination, { force: true });
    } catch (err) {
      process.stderr.write(
        `acp-extension-oi: cannot replace cached oi (${err instanceof Error ? err.message : String(err)}); falling back to "oi" on PATH\n`
      );
      return 'oi';
    }
  }

  process.stderr.write(`acp-extension-oi: downloading oi ${OI_VERSION} (${platform}/${arch})...\n`);
  try {
    await downloadOiBinary(
      resolveOiDownloadUrl(target.asset, env),
      destination,
      target.sha256,
      options.fetchImpl,
      env
    );
    return destination;
  } catch (err) {
    process.stderr.write(
      `acp-extension-oi: could not download oi ${OI_VERSION} (${err instanceof Error ? err.message : String(err)}); falling back to "oi" on PATH\n`
    );
    return 'oi';
  }
}
