import { spawn } from 'node:child_process';

export interface RunOiSetupOptions {
  env?: NodeJS.ProcessEnv;
}

/**
 * Terminal-auth entry point: run `oi`'s interactive TUI so the user can add a
 * model provider (`/provider`) or sign in (`oi login codex|grok`). The process
 * inherits the caller's stdio, so the client must provide a real TTY.
 */
export async function runOiSetup(
  oiPath: string,
  options: RunOiSetupOptions = {}
): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    process.stderr.write(
      'acp-extension-oi: oi setup needs a terminal. Run `acp-extension-oi --setup` in a terminal, or configure oi separately.\n'
    );
    return 1;
  }

  return await new Promise<number>((resolve) => {
    const child = spawn(oiPath, [], {
      stdio: 'inherit',
      env: { ...(options.env ?? process.env), OI_NO_UPDATE: '1' },
    });
    child.once('error', (err) => {
      process.stderr.write(
        `acp-extension-oi: could not start oi setup (${err.message}). Install oi from https://oi.egoist.dev/install.sh or set OI_PATH / --oi-path.\n`
      );
      resolve(1);
    });
    child.once('exit', (code, signal) => {
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}
