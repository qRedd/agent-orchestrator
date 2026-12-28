import { spawn } from 'node:child_process';

/** Ends a program together with everything it started. Never throws: a failed spawn would otherwise stop the server. */
export function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { shell: false, windowsHide: true });
    killer.on('error', () => resolve());
    killer.on('close', () => resolve());
  });
}

export function openExplorer(arg: string): void {
  const explorer = spawn('explorer.exe', [arg], { shell: false, windowsHide: true, detached: true });
  explorer.on('error', (err) => console.error(`explorer.exe: ${err.message}`));
  explorer.unref();
}

const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

/** Runs a short command. Always settles, also when the program cannot be stopped after the time limit. */
export function runQuick(
  exe: string,
  args: string[],
  { env = process.env, timeoutMs = 15_000, cwd }: { env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string } = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(exe, args, { env, cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      void killProcessTree(child.pid);
      resolve({ code: null, stdout, stderr: stderr || 'timed out' });
    }, timeoutMs);
    const done = (code: number | null, error?: string) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr: error ?? stderr });
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => { if (stdout.length < MAX_OUTPUT_CHARS) stdout += c; });
    child.stderr?.on('data', (c: string) => { if (stderr.length < MAX_OUTPUT_CHARS) stderr += c; });
    child.on('close', (code) => done(code));
    child.on('error', (err) => done(null, err.message));
  });
}
