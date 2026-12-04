import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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
  size: number;
}

const OI_BINARIES: Record<string, OiBinaryTarget> = {
  'darwin-arm64': {
    asset: 'oi-darwin-arm64',
    binary: 'oi',
    sha256: '414bfe751f8dbfcf7277e529e6208d0b96837dc33bcc2f8e52b4f63e7f900f11',
    size: 3_676_224,
  },
  'linux-arm64': {
    asset: 'oi-linux-arm64',
    binary: 'oi',
    sha256: 'f586fe75691f31166840b6a1434edb9c32072196b2b4eaf1ed7d7d355cfec0e8',
    size: 3_615_096,
  },
  'linux-x64': {
    asset: 'oi-linux-x64',
    binary: 'oi',
    sha256: '719fcb461aca13d7a8946721cd26d3dba469d194e3f3b9eba194ba2b4eef0e10',
    size: 3_909_416,
  },
  'win32-arm64': {
    asset: 'oi-windows-arm64.exe',
    binary: 'oi.exe',
    sha256: '0509e666ae1e6ffce81666d9accc38a1cbe5b57fa373d917f868165aede03c29',
    size: 3_683_328,
  },
  'win32-x64': {
    asset: 'oi-windows-x64.exe',
    binary: 'oi.exe',
    sha256: 'd5931abd37b7551b066f6ed4c1d5aff2b8f03026f300517e55bd9f51cbff6f77',
    size: 4_144_640,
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
      writeFileSync(tmp, Buffer.from(await response.arrayBuffer()));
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
        '-fsSL',
        '--retry', '2',
        '--retry-delay', '1',
        '--connect-timeout', '15',
        '--max-time', '45',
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
      if (err.code === 'ENOENT') resolve(false);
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
  mkdirSync(path.dirname(destination), { recursive: true });
  const tmp = `${destination}.tmp-${process.pid}-${Date.now()}`;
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
    if (existsSync(destination)) rmSync(destination, { force: true });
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
    throw new Error(
      `No official oi release for ${platform}/${arch}. Install oi from https://oi.egoist.dev/install.sh and set OI_PATH, or use a supported platform.`
    );
  }

  const destination = resolveOiCachePath(key, target.binary, env);
  if (existsSync(destination)) {
    try {
      if ((await sha256File(destination)) === target.sha256) {
        if (process.platform !== 'win32') chmodSync(destination, 0o755);
        return destination;
      }
    } catch {
      // Re-download a corrupt cache entry.
    }
    rmSync(destination, { force: true });
  }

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

/** Resolve the size of a cached/downloaded binary (used by diagnostics/tests). */
export function oiBinarySize(file: string): number | undefined {
  try {
    return statSync(file).size;
  } catch {
    return undefined;
  }
}
