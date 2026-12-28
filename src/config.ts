import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.ORCH_DATA_DIR ? path.resolve(process.env.ORCH_DATA_DIR) : path.join(PROJECT_ROOT, 'data');
export const OUTPUT_DIR = process.env.ORCH_OUTPUT_DIR ? path.resolve(process.env.ORCH_OUTPUT_DIR) : path.join(PROJECT_ROOT, 'output');
export const TMP_DIR = process.env.ORCH_TMP_DIR ? path.resolve(process.env.ORCH_TMP_DIR) : path.join(PROJECT_ROOT, 'tmp');
export const WEB_DIST_DIR = path.join(PROJECT_ROOT, 'web', 'dist');
export const DB_PATH = path.join(DATA_DIR, 'orchestrator.sqlite');
export const TOKEN_PATH = path.join(DATA_DIR, 'auth-token');

export const HOST = '127.0.0.1';
export const PORT = Number(process.env.ORCH_PORT || 4747);
export const AUTH_COOKIE_NAME = 'orch_session';
export const DEFAULT_TIMEOUT_SEC = 300;
export const DEFAULT_MAX_CONCURRENCY = 2;
export const DEFAULT_CLAUDE_MODEL = 'sonnet';
export const CLAUDE_MODELS = ['sonnet', 'opus'] as const;
export const DEFAULT_AGY_MODEL = 'gemini-4-neon-high';
export const AGY_MODELS = [
  'gemini-4-neon-high',
  'gemini-4-neon-medium',
  'gemini-4-neon-low',
  'gemini-4-carbon-high',
  'gemini-helium-medium',
] as const;

export function ensureDirectories(): void {
  for (const dir of [DATA_DIR, OUTPUT_DIR, TMP_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadOrCreateToken(): string {
  ensureDirectories();
  if (fs.existsSync(TOKEN_PATH)) {
    const existing = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_PATH, token + '\n', { encoding: 'utf8', mode: 0o600 });
  return token;
}

export function resolveClaudeExe(): string | null {
  const fromEnv = process.env.CLAUDE_BIN;
  if (fromEnv && isFile(fromEnv)) return fromEnv;
  const inPath = findInPath('claude');
  if (inPath) return inPath;

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const claudeData = path.join(localAppData, 'Claude-Data');
    const found: Array<{ exe: string; mtimeMs: number }> = [];
    if (fs.existsSync(claudeData)) {
      for (const pkg of safeReadDir(claudeData)) {
        const ccDir = path.join(claudeData, pkg, 'claude-code');
        if (!isDir(ccDir)) continue;
        for (const ver of safeReadDir(ccDir)) {
          const verDir = path.join(ccDir, ver);
          if (!isDir(verDir)) continue;
          for (const hash of safeReadDir(verDir)) {
            const exe = path.join(verDir, hash, 'claude.exe');
            if (fs.existsSync(exe)) {
              try {
                found.push({ exe, mtimeMs: fs.statSync(exe).mtimeMs });
              } catch {
                // ignore unreadable entry
              }
            }
          }
        }
      }
    }
    if (found.length > 0) {
      found.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return found[0].exe;
    }
  }

  return null;
}

export function resolveAgyExe(): string | null {
  const fromEnv = process.env.AGY_BIN;
  if (fromEnv && isFile(fromEnv)) return fromEnv;
  const inPath = findInPath('agy');
  if (inPath) return inPath;

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const fallback = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(fallback)) return fallback;
  }

  return null;
}

/** Only a real program: Node refuses to start .cmd files without a shell, and a shell would reinterpret the arguments. */
function findInPath(name: string): string | null {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (dir && isFile(path.join(dir, file))) return path.join(dir, file);
  }
  return null;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function safeReadDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
