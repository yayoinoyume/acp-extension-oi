#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { pathToFileURL } from 'node:url';
import { ADAPTER_NAME, ADAPTER_VERSION } from './capabilities.js';
import { ensureOiBinary } from './oi-download.js';
import { OiAcpProxy } from './proxy.js';
import { runOiSetup } from './setup.js';

export { OiAcpProxy } from './proxy.js';
export { OiRpcProcess, resolveOiExecutable } from './oi-process.js';
export * from './capabilities.js';
export * from './models-config.js';
export * from './titles.js';
export * from './usage.js';
export * from './fork.js';
export * from './history.js';
export * from './subagents.js';
export * from './oi-download.js';
export * from './setup.js';
export * from './types.js';

export interface ParsedCliArgs {
  oiPath?: string;
  oiArgs: string[];
  help: boolean;
  version: boolean;
  setup: boolean;
}

const FORWARDED_VALUE_FLAGS = new Set([
  '--db',
  '--sandbox',
  '--write-root',
  '--plugin',
  '--model',
  '-m',
  '--effort',
]);

const FORWARDED_BOOL_FLAGS = new Set([
  '--no-net',
  '--no-plugins',
  '--fast',
  '--yolo',
  '--read-only',
  '-y',
  '--yes',
]);

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let oiPath: string | undefined;
  const oiArgs: string[] = [];
  let help = false;
  let version = false;
  let setup = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '-v' || arg === '--version') {
      version = true;
    } else if (arg === '--setup') {
      setup = true;
    } else if (arg === '--oi-path') {
      const next = argv[i + 1];
      if (!next) throw new Error('--oi-path requires a path argument');
      oiPath = next;
      i += 1;
    } else if (arg.startsWith('--oi-path=')) {
      const val = arg.slice('--oi-path='.length);
      if (!val) throw new Error('--oi-path requires a path argument');
      oiPath = val;
    } else if (FORWARDED_VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (!next) throw new Error(`${arg} requires a value`);
      oiArgs.push(arg, next);
      i += 1;
    } else if (arg.includes('=')) {
      const eq = arg.indexOf('=');
      const flag = arg.slice(0, eq);
      const val = arg.slice(eq + 1);
      if (FORWARDED_VALUE_FLAGS.has(flag) && val.length > 0) {
        oiArgs.push(flag, val);
      } else {
        throw new Error(`Unknown option: ${arg}`);
      }
    } else if (FORWARDED_BOOL_FLAGS.has(arg)) {
      oiArgs.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { oiPath, oiArgs, help, version, setup };
}

function printHelp(): void {
  process.stderr.write(
    `${ADAPTER_NAME} v${ADAPTER_VERSION}\n` +
      `Lody ACP v1 adapter for egoist/oi (oi rpc).\n\n` +
      `Usage:\n` +
      `  acp-extension-oi [--oi-path /path/to/oi] [--db PATH] [--sandbox on|require|off] [--no-net]\n` +
      `  acp-extension-oi --setup\n\n` +
      `Environment:\n` +
      `  OI_PATH        Path to the oi binary (skips the pinned download)\n` +
      `  OI_DOWNLOAD_BASE_URL  Optional mirror base for the pinned oi release assets\n` +
      `  ACP_EXTENSION_OI_CACHE_DIR  Optional cache root override\n` +
      `  OI_DB          Override oi SQLite database path\n` +
      `  OI_NO_UPDATE   Forced to 1 for the spawned oi rpc child process\n` +
      `  OI_MODEL_PROVIDERS  Optional comma/space-separated provider allowlist (or * for all)\n`
  );
}

function exitBySignal(signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    const code = osConstants.signals[signal] ?? 15;
    process.exit(128 + code);
    return;
  }
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
}

export function isMainEntrypoint(argv1: string | undefined, metaUrl: string): boolean {
  if (typeof argv1 !== 'string' || argv1.length === 0) return false;
  try {
    return pathToFileURL(realpathSync(argv1)).href === metaUrl;
  } catch {
    return pathToFileURL(argv1).href === metaUrl;
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    process.exit(0);
  }
  if (parsed.version) {
    process.stdout.write(`${ADAPTER_VERSION}\n`);
    process.exit(0);
  }

  if (parsed.setup && (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)) {
    process.stderr.write(
      'acp-extension-oi: oi setup needs a terminal. Run `acp-extension-oi --setup` in a terminal, or configure oi separately.\n'
    );
    process.exit(1);
  }

  const startupAbort = new AbortController();
  let startupSignal: NodeJS.Signals | null = null;
  const onStartupSignal = (sig: NodeJS.Signals) => {
    startupSignal ??= sig;
    startupAbort.abort();
  };
  process.on('SIGTERM', onStartupSignal);
  process.on('SIGINT', onStartupSignal);
  process.on('SIGHUP', onStartupSignal);

  let oiPath: string;
  try {
    oiPath = await ensureOiBinary({
      explicitPath: parsed.oiPath,
      signal: startupAbort.signal,
    });
  } catch (err) {
    if (startupSignal) {
      exitBySignal(startupSignal);
      return;
    }
    throw err;
  } finally {
    process.off('SIGTERM', onStartupSignal);
    process.off('SIGINT', onStartupSignal);
    process.off('SIGHUP', onStartupSignal);
  }

  if (startupSignal) {
    exitBySignal(startupSignal);
    return;
  }

  if (parsed.setup) {
    process.exit(await runOiSetup(oiPath));
  }

  let shuttingDown = false;
  const proxy = new OiAcpProxy({
    oiPath,
    oiArgs: parsed.oiArgs,
    cwd: process.cwd(),
    onFatal: (err) => {
      process.stderr.write(`${ADAPTER_NAME}: ${err.message}\n`);
      process.exit(1);
    },
    onClose: () => {
      process.exit(0);
    },
  });

  const handleSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      // Second signal: force-kill child group immediately regardless of `closed` flag
      proxy.forceKillUpstream();
      exitBySignal(signal);
      return;
    }
    shuttingDown = true;
    // invokeOnClose=false so onClose does NOT swallow the signal exit code with process.exit(0)
    void proxy.shutdown(false, false).finally(() => {
      exitBySignal(signal);
    });
  };

  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGHUP', () => handleSignal('SIGHUP'));

  proxy.start();
}

if (isMainEntrypoint(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${ADAPTER_NAME}: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
