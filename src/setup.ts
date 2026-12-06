import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';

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

    // Keep the wrapper alive on SIGINT so oi's interactive TUI can handle Ctrl-C
    // and restore terminal raw mode cleanly; forward SIGTERM/SIGHUP to the child.
    const onSigint = () => {};
    const onSigterm = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if child already exited
      }
    };
    const onSighup = () => {
      try {
        child.kill('SIGHUP');
      } catch {
        // Ignore if child already exited
      }
    };

    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    process.on('SIGHUP', onSighup);

    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.off('SIGHUP', onSighup);
      resolve(exitCode);
    };

    child.once('error', (err) => {
      process.stderr.write(
        `acp-extension-oi: could not start oi setup (${err.message}). Install oi from https://oi.egoist.dev/install.sh or set OI_PATH / --oi-path.\n`
      );
      finish(1);
    });
    child.once('close', (code, signal) => {
      if (code !== null) {
        finish(code);
      } else if (signal) {
        finish(128 + (osConstants.signals[signal] ?? 1));
      } else {
        finish(0);
      }
    });
  });
}
