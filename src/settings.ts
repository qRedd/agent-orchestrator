import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGY_MODELS,
  CLAUDE_MODELS,
  DATA_DIR,
  DEFAULT_AGY_MODEL,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_TIMEOUT_SEC,
  OUTPUT_DIR,
  resolveAgyExe,
  resolveClaudeExe,
} from './config.js';
import { runQuick } from './process.js';
import { AUTO_MODEL } from './router.js';
import type { ClaudeAuth } from './runners.js';
import { fetchAgyUsage, getAgyVersion } from './usage.js';

export interface OrchestratorSettings {
  claudeVerifyModel: string;
  claudeAskModel: string;
  agyVerifyModel: string;
  agyAskModel: string;
  agyImageModel: string;
  claudeAuth: ClaudeAuth;
  timeoutSec: number;
  maxConcurrency: number;
}

export const DEFAULT_SETTINGS: OrchestratorSettings = {
  claudeVerifyModel: AUTO_MODEL,
  claudeAskModel: AUTO_MODEL,
  agyVerifyModel: AUTO_MODEL,
  agyAskModel: AUTO_MODEL,
  agyImageModel: DEFAULT_AGY_MODEL,
  claudeAuth: 'account',
  timeoutSec: DEFAULT_TIMEOUT_SEC,
  maxConcurrency: DEFAULT_MAX_CONCURRENCY,
};

export function validateSettingsPatch(
  raw: Record<string, unknown>
): { ok: true; value: Partial<OrchestratorSettings> } | { ok: false; field: string; error: string } {
  const out: Partial<OrchestratorSettings> = {};
  const claudeSet = new Set<string>([AUTO_MODEL, ...CLAUDE_MODELS]);
  const agySet = new Set<string>(AGY_MODELS);

  for (const key of ['claudeVerifyModel', 'claudeAskModel'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'string' || !claudeSet.has(raw[key])) {
        return { ok: false, field: key, error: `Invalid Claude model. Options: ${[...claudeSet].join(', ')}` };
      }
      out[key] = raw[key];
    }
  }
  for (const key of ['agyVerifyModel', 'agyAskModel', 'agyImageModel'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'string' || !(agySet.has(raw[key]) || (raw[key] === AUTO_MODEL && key !== 'agyImageModel'))) {
        return { ok: false, field: key, error: `Invalid Antigravity model. Options: ${[...(key === 'agyImageModel' ? [] : [AUTO_MODEL]), ...AGY_MODELS].join(', ')}` };
      }
      out[key] = raw[key];
    }
  }
  if (raw.claudeAuth !== undefined) {
    if (raw.claudeAuth !== 'account' && raw.claudeAuth !== 'apiKey') {
      return { ok: false, field: 'claudeAuth', error: 'Claude sign-in must be "account" or "apiKey".' };
    }
    out.claudeAuth = raw.claudeAuth;
  }
  if (raw.timeoutSec !== undefined) {
    const n = raw.timeoutSec;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 10 || n > 1800) {
      return { ok: false, field: 'timeoutSec', error: 'The time limit must be a whole number from 10 to 1800 seconds.' };
    }
    out.timeoutSec = n;
  }
  if (raw.maxConcurrency !== undefined) {
    const n = raw.maxConcurrency;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 4) {
      return { ok: false, field: 'maxConcurrency', error: 'Requests at the same time must be from 1 to 4.' };
    }
    out.maxConcurrency = n;
  }
  return { ok: true, value: out };
}

export async function checkClaudeStatus(): Promise<{
  found: boolean;
  path: string | null;
  version: string | null;
  authenticated: boolean | null;
  authMethod: string | null;
  loginCommand: string | null;
  checkedAt: string;
  /** Only whether it is set: the key itself never leaves the server. */
  apiKeyFound: boolean;
}> {
  const apiKeyFound = Boolean(process.env.ANTHROPIC_API_KEY?.trim());
  const exe = resolveClaudeExe();
  const checkedAt = new Date().toISOString();
  if (!exe) {
    return { found: false, path: null, version: null, authenticated: false, authMethod: null, loginCommand: null, checkedAt, apiKeyFound };
  }
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const [vRes, aRes] = await Promise.all([
    runQuick(exe, ['--version'], { env }),
    runQuick(exe, ['auth', 'status'], { env }),
  ]);
  let authenticated: boolean | null = null;
  let authMethod: string | null = null;
  try {
    const parsed = JSON.parse(aRes.stdout) as Record<string, unknown>;
    authenticated = parsed.loggedIn === true;
    // Never expose email, orgId, orgName, or UUIDs!
    authMethod = typeof parsed.authMethod === 'string' ? parsed.authMethod : null;
  } catch {
    authenticated = aRes.code === null ? null : aRes.code === 0; // null: no answer in time
  }
  return {
    found: true,
    path: exe,
    version: vRes.stdout.trim().split(/\r?\n/)[0] || null,
    authenticated,
    authMethod,
    loginCommand: `"${exe}" auth login`,
    checkedAt,
    apiKeyFound,
  };
}

export async function checkAgyStatus(): Promise<{
  found: boolean;
  path: string | null;
  version: string | null;
  authenticated: boolean | null;
  loginCommand: string | null;
  checkedAt: string;
}> {
  const exe = resolveAgyExe();
  const checkedAt = new Date().toISOString();
  if (!exe) {
    return { found: false, path: null, version: null, authenticated: false, loginCommand: null, checkedAt };
  }
  const [version, usage] = await Promise.all([getAgyVersion(), fetchAgyUsage()]);
  return {
    found: true,
    path: exe,
    version,
    authenticated: usage !== null ? true : null, // a failed call can also mean no connection
    loginCommand: `"${exe}" login`,
    checkedAt,
  };
}

export function checkMcpRegistrations(): { claude: boolean; antigravity: boolean } {
  const hasEntry = (filePath: string): boolean => {
    try {
      if (!fs.existsSync(filePath)) return false;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      const servers = parsed.mcpServers as Record<string, unknown> | undefined;
      return Boolean(servers && typeof servers === 'object' && 'agent-orchestrator' in servers);
    } catch {
      return false;
    }
  };
  return {
    claude: hasEntry(path.join(os.homedir(), '.claude.json')),
    antigravity: hasEntry(path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json')),
  };
}

function dirSizeBytes(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full); // links are not followed: they could form a loop
      if (st.isFile()) total += st.size;
      else if (st.isDirectory()) total += dirSizeBytes(full);
    } catch {}
  }
  return total;
}

export function getStorageStats(): { dataBytes: number; outputBytes: number; totalBytes: number } {
  const dataBytes = dirSizeBytes(DATA_DIR);
  const outputBytes = dirSizeBytes(OUTPUT_DIR);
  return { dataBytes, outputBytes, totalBytes: dataBytes + outputBytes };
}

export function moveFileToRecycleBin(filePath: string): Promise<{ ok: boolean; recycled: boolean; error?: string }> {
  return new Promise((resolve) => {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) {
      return resolve({ ok: true, recycled: false });
    }
    const psScript = `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:ORCH_DELETE_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
    void runQuick('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: { ...process.env, ORCH_DELETE_TARGET: abs },
      timeoutMs: 30_000,
    }).then(({ code, stderr }) => {
      if (!fs.existsSync(abs)) resolve({ ok: true, recycled: true });
      else resolve({ ok: false, recycled: false, error: stderr.trim() || `Exit ${code}` });
    });
  });
}
