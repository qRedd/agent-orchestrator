import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.ORCH_DATA_DIR ? path.resolve(process.env.ORCH_DATA_DIR) : path.join(PROJECT_ROOT, 'data');
const TOKEN_PATH = path.join(DATA_DIR, 'auth-token');
const ORCH_PORT = Number(process.env.ORCH_PORT || 4747);
const ORCH_BASE = `http://127.0.0.1:${ORCH_PORT}`;
const POLL_INTERVAL_MS = 1500;
const WAIT_WINDOW_MS = Number(process.env.MCP_WAIT_WINDOW_MS || 45000);
const START_CMD = `node "${path.join(PROJECT_ROOT, 'dist', 'server.js')}"`;

const CALLER_RAW = (process.env.BRIDGE_CALLER || '').trim();
if (CALLER_RAW !== 'claude' && CALLER_RAW !== 'antigravity') {
  process.stderr.write('agent-orchestrator MCP error: BRIDGE_CALLER must be "claude" or "antigravity".\n');
  process.exit(1);
}
const CALLER: 'claude' | 'antigravity' = CALLER_RAW;

const BRIDGE_DEPTH = Number(process.env.BRIDGE_DEPTH || '0');

function readToken(): string {
  try {
    const tok = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (!tok) throw new Error('Token file is empty');
    return tok;
  } catch {
    throw new Error(
      `Cannot read the local orchestrator token. Start the orchestrator with: ${START_CMD}`
    );
  }
}

function assertDepthAllowed(): void {
  if (!Number.isNaN(BRIDGE_DEPTH) && BRIDGE_DEPTH >= 1) {
    throw new Error('HOP_LIMIT: BRIDGE_DEPTH >= 1 — recursive calls between agents are refused.');
  }
}

function offlineError(): Error {
  return new Error(
    `The local orchestrator is not responding on ${ORCH_BASE}. Open the Agent Orchestrator app or run: ${START_CMD}`
  );
}

async function apiRequest<T = Record<string, unknown>>(
  method: 'GET' | 'POST',
  apiPath: string,
  body?: Record<string, unknown>
): Promise<{ status: number; data: T }> {
  const token = readToken();
  let res: Response;
  try {
    res = await fetch(`${ORCH_BASE}${apiPath}`, {
      method,
      headers: {
        'x-orchestrator-token': token,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw offlineError();
  }

  let data: T;
  try {
    data = (await res.json()) as T;
  } catch {
    throw new Error(`Orchestrator returned non-JSON response (HTTP ${res.status})`);
  }
  return { status: res.status, data };
}

interface OrchestratorJob {
  id: string;
  caller: string;
  target: string;
  source: string;
  type: string;
  model: string;
  status: string;
  verdict: string | null;
  structured_output: {
    verdict: string;
    summary: string;
    issues: Array<{
      severity: string;
      file: string;
      line: number;
      description: string;
      evidence: string;
    }>;
  } | null;
  output_image_path?: string | null;
  image_meta?: {
    format: string;
    mime: string;
    bytes: number;
    width: number | null;
    height: number | null;
    aspect: string;
    filename?: string;
  } | null;
  response_text: string | null;
  error: string | null;
  duration_ms: number | null;
  hashes_ok: boolean | null;
  routing?: { difficulty: string; effort: string; attempts: unknown[] } | null;
}

function formatJobOutput(job: OrchestratorJob, timedOutWaiting = false, reused = false) {
  const payload: Record<string, unknown> = {
    job_id: job.id,
    status: job.status,
    caller: job.caller,
    target: job.target,
    model: job.model,
    effort: job.routing?.effort,
    difficulty: job.routing?.difficulty,
    duration_ms: job.duration_ms,
    verdict: job.verdict ?? job.structured_output?.verdict ?? null,
    summary: job.structured_output?.summary ?? null,
    issues: job.structured_output?.issues ?? null,
    hashes_ok: job.hashes_ok,
    response_text: job.type === 'ask' ? job.response_text : undefined,
    image_path: job.type === 'image' ? job.output_image_path ?? null : undefined,
    width: job.type === 'image' ? job.image_meta?.width ?? null : undefined,
    height: job.type === 'image' ? job.image_meta?.height ?? null : undefined,
    bytes: job.type === 'image' ? job.image_meta?.bytes ?? null : undefined,
    format: job.type === 'image' ? job.image_meta?.format ?? null : undefined,
    error: job.error,
    ...(/^IMAGE_(QUOTA|OVERLOADED)/.test(job.error ?? '')
      ? { next_step: 'Do not retry now. Tell the user that they can open the request in the Agent Orchestrator app and continue in Gemini web.' }
      : {}),
  };

  if (reused) {
    payload.note = 'Reused result: the same claim on the same unchanged files was checked in the last 24 hours. For a new check, name a model.';
  }

  if (job.status === 'completed' && job.hashes_ok === false) {
    payload.warning = 'The files changed during the check. The verdict is about the version at its start; check again if the changes matter.';
  }

  if (timedOutWaiting) {
    payload.note = `The request is still running after ${Math.round(WAIT_WINDOW_MS / 1000)}s. Keep following it by calling get_result with job_id="${job.id}".`;
  }

  return {
    isError: ['error', 'timeout', 'cancelled'].includes(job.status),
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function pollJob(
  jobId: string,
  extra: { signal?: AbortSignal; sendNotification?: (n: unknown) => Promise<void>; _meta?: { progressToken?: string | number } }
): Promise<{ job: OrchestratorJob; stillRunning: boolean }> {
  const start = Date.now();
  let step = 0;

  let cancelRequest: Promise<unknown> | null = null;
  const triggerCancel = () => {
    cancelRequest ??= apiRequest('POST', `/api/jobs/${encodeURIComponent(jobId)}/cancel`).catch(() => {});
    return cancelRequest;
  };
  const isDone = (job: OrchestratorJob) => ['completed', 'error', 'timeout', 'cancelled'].includes(job.status);
  const readJob = async (): Promise<OrchestratorJob> => {
    const r = await apiRequest<{ job?: OrchestratorJob; error?: string }>('GET', `/api/jobs/${encodeURIComponent(jobId)}`);
    if (r.status === 404) throw new Error('The request no longer exists: it was deleted from the history.');
    if (r.status !== 200 || !r.data.job) throw new Error(r.data.error || `Could not read the request status (HTTP ${r.status})`);
    return r.data.job;
  };
  const cancelledResult = async (): Promise<{ job: OrchestratorJob; stillRunning: boolean }> => {
    await triggerCancel();
    const last = await readJob().catch(() => null);
    if (last && isDone(last)) return { job: last, stillRunning: false };
    // The program is still being stopped, but for the caller the request is over.
    return {
      job: {
        ...(last ?? {
          id: jobId, caller: CALLER, target: '', source: 'mcp', type: '', model: '', verdict: null,
          structured_output: null, response_text: null, duration_ms: Date.now() - start, hashes_ok: null,
        }),
        status: 'cancelled',
        error: 'Cancelled by the MCP client',
      },
      stillRunning: false,
    };
  };
  extra.signal?.addEventListener('abort', triggerCancel, { once: true });

  try {
    while (Date.now() - start < WAIT_WINDOW_MS) {
      if (extra.signal?.aborted) return await cancelledResult();

      const job = await readJob();
      if (isDone(job)) return { job, stillRunning: false };

      step++;
      if (extra._meta?.progressToken !== undefined && extra.sendNotification) {
        await extra
          .sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken: extra._meta.progressToken,
              progress: step,
              message: `job_id=${jobId} status=${job.status}`,
            },
          })
          .catch(() => {});
      }

      await sleep(POLL_INTERVAL_MS, extra.signal);
    }

    if (extra.signal?.aborted) return await cancelledResult();
    const job = await readJob();
    return { job, stillRunning: !isDone(job) };
  } finally {
    extra.signal?.removeEventListener('abort', triggerCancel);
  }
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

const server = new McpServer({
  name: 'agent-orchestrator',
  version: '0.1.0',
});

server.tool(
  'cross_verify',
  'Send a claim with the given files or diff to the other agent (Claude or Antigravity/Gemini) for an independent, read-only check. NOTE: the content of the files and diff goes to the other AI provider.',
  {
    claim: z.string().min(1).describe('The claim to check'),
    originalRequest: z.string().optional().describe('What the user asked for, word for word. Send it when the work answers a request, so that the check does not rest only on your own claim. Leave out secrets and personal data.'),
    cwd: z.string().min(1).describe('Absolute path of the project folder'),
    files: z.array(z.string()).optional().describe('Paths of the files to check (relative to cwd or absolute)'),
    diff: z.string().optional().describe('Git diff to check'),
    model: z.string().optional().describe('Leave empty: the model and effort are chosen automatically. Fill in only if the user asks for a specific model.'),
    difficulty: z.enum(['simple', 'normal', 'hard']).optional().describe('Your estimate: simple = direct check, little code; normal = logic over several steps; hard = security, concurrency, critical data or a lot of code. Leave empty if you are not sure.'),
    timeoutSec: z.number().int().min(1).max(1800).optional().describe('Time limit in seconds (max 1800)'),
  },
  async (args, extra) => {
    try {
      assertDepthAllowed();
      if (!path.isAbsolute(args.cwd)) {
        return errorResult('cwd must be an absolute path.');
      }
      if ((!args.files || args.files.length === 0) && (!args.diff || !args.diff.trim())) {
        return errorResult('Send at least one file or a diff.');
      }

      const target = CALLER === 'claude' ? 'antigravity' : 'claude';
      const created = await apiRequest<{ job?: OrchestratorJob; error?: string; reused?: boolean }>('POST', '/api/cross-verify', {
        caller: CALLER,
        source: 'mcp',
        target,
        claim: args.claim,
        originalRequest: args.originalRequest,
        cwd: args.cwd,
        files: args.files,
        diff: args.diff,
        model: args.model,
        difficulty: args.difficulty,
        timeoutSec: args.timeoutSec,
      });

      if (created.status !== 202 && created.status !== 200) {
        return errorResult(created.data.error || `HTTP error ${created.status}`);
      }
      if (!created.data.job) {
        return errorResult('Invalid response from the orchestrator (no job).');
      }

      const { job, stillRunning } = await pollJob(created.data.job.id, {
        signal: extra.signal,
        _meta: extra._meta,
        sendNotification: (n) => extra.sendNotification(n as never),
      });
      return formatJobOutput(job, stillRunning, created.data.reused === true);
    } catch (err) {
      return errorResult((err as Error).message);
    }
  }
);

server.tool(
  'ask_agent',
  'Send a read-only question to the other agent (Claude or Antigravity/Gemini). The agent does NOT see the project files: put the relevant code in the prompt or use cross_verify with files. NOTE: the prompt goes to the other AI provider.',
  {
    prompt: z.string().min(1).describe('The question for the other agent'),
    target: z.enum(['claude', 'antigravity']).optional().describe('The agent that answers (cannot be the caller)'),
    model: z.string().optional().describe('Leave empty: the model and effort are chosen automatically. Fill in only if the user asks for a specific model.'),
    difficulty: z.enum(['simple', 'normal', 'hard']).optional().describe('Your estimate: simple = direct check, little code; normal = logic over several steps; hard = security, concurrency, critical data or a lot of code. Leave empty if you are not sure.'),
    timeoutSec: z.number().int().min(1).max(1800).optional().describe('Time limit in seconds (max 1800)'),
  },
  async (args, extra) => {
    try {
      assertDepthAllowed();
      const target = args.target ?? (CALLER === 'claude' ? 'antigravity' : 'claude');
      if (target === CALLER) {
        return errorResult(`SELF_CALL: Through MCP, "${CALLER}" cannot call itself.`);
      }

      const created = await apiRequest<{ job?: OrchestratorJob; error?: string }>('POST', '/api/ask', {
        caller: CALLER,
        source: 'mcp',
        target,
        prompt: args.prompt,
        model: args.model,
        difficulty: args.difficulty,
        timeoutSec: args.timeoutSec,
      });

      if (created.status !== 202 && created.status !== 200) {
        return errorResult(created.data.error || `HTTP error ${created.status}`);
      }
      if (!created.data.job) {
        return errorResult('Invalid response from the orchestrator (no job).');
      }

      const { job, stillRunning } = await pollJob(created.data.job.id, {
        signal: extra.signal,
        _meta: extra._meta,
        sendNotification: (n) => extra.sendNotification(n as never),
      });
      return formatJobOutput(job, stillRunning);
    } catch (err) {
      return errorResult((err as Error).message);
    }
  }
);

server.tool(
  'get_result',
  'Follow an existing request and get its result by job_id (waits up to 45 s before returning the current status).',
  {
    job_id: z.string().min(1).describe('The request ID returned by another tool of this server'),
  },
  async (args, extra) => {
    try {
      assertDepthAllowed();
      const { job, stillRunning } = await pollJob(args.job_id, {
        signal: extra.signal,
        _meta: extra._meta,
        sendNotification: (n) => extra.sendNotification(n as never),
      });
      return formatJobOutput(job, stillRunning);
    } catch (err) {
      return errorResult((err as Error).message);
    }
  }
);

if (CALLER === 'claude') {
  server.tool(
    'generate_image',
    'Generate an image (PNG/JPEG/WebP) through Antigravity and save it in the output folder of the orchestrator. Returns the absolute path, size and job_id (no base64). NOTE: the prompt goes to Google.',
    {
      prompt: z.string().min(1).max(4000).describe('Description of the image'),
      aspect: z.enum(['1:1', '16:9', '9:16', '4:3', '3:4']).optional().describe('Aspect ratio (default 1:1)'),
      filename: z.string().optional().describe('Optional base name (only letters, digits, - and _)'),
      model: z.string().optional().describe('Optional Gemini model'),
      timeoutSec: z.number().int().min(10).max(1800).optional().describe('Time limit in seconds (max 1800)'),
    },
    async (args, extra) => {
      try {
        assertDepthAllowed();
        const created = await apiRequest<{ job?: OrchestratorJob; error?: string }>('POST', '/api/generate-image', {
          caller: CALLER,
          source: 'mcp',
          prompt: args.prompt,
          aspect: args.aspect ?? '1:1',
          filename: args.filename,
          model: args.model,
          timeoutSec: args.timeoutSec,
        });
        if (created.status !== 202 && created.status !== 200) {
          return errorResult(created.data.error || `HTTP error ${created.status}`);
        }
        if (!created.data.job) {
          return errorResult('Invalid response from the orchestrator (no job).');
        }
        const { job, stillRunning } = await pollJob(created.data.job.id, {
          signal: extra.signal,
          _meta: extra._meta,
          sendNotification: (n) => extra.sendNotification(n as never),
        });
        return formatJobOutput(job, stillRunning);
      } catch (err) {
        return errorResult((err as Error).message);
      }
    }
  );
}

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`agent-orchestrator MCP fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
