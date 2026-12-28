import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_AGY_MODEL, DEFAULT_MAX_CONCURRENCY, DEFAULT_TIMEOUT_SEC } from './config.js';
import type { AgentName, CallerName, JobRecord, JobStore, RequestSource } from './db.js';
import { abortToOutput, runAskAgent, runCrossVerify, runGenerateImage, type RunOutput } from './runners.js';
import type { ClaudeAuth } from './runners.js';
import {
  addUsage,
  assessDifficulty,
  AUTO_MODEL,
  DIFFICULTIES,
  contentKey,
  estimateMaterial,
  isQuotaTight,
  nextDifficulty,
  pickRoute,
  type Difficulty,
  type Routing,
} from './router.js';
import { classifyImageFailure, sanitizeBaseFilename, VALID_ASPECTS, type ImageAspect } from './images.js';
import { findSensitivePathInDiff } from './schema.js';

import { tokenCounts } from './cost.js';
import { fetchAgyUsage } from './usage.js';

export const MAX_TIMEOUT_SEC = 1800;
const HOP_LIMIT =
  'HOP_LIMIT: The orchestrator is running a request to Antigravity. Until it ends, requests from Antigravity are refused, so that the agents do not call each other in a loop. Try again after it ends.';
const OVERLOAD_RETRY_MS = 15_000;
const REUSE_WINDOW_MS = 24 * 3600_000;

export interface EnqueueImageRequest {
  caller: CallerName;
  source: RequestSource;
  model?: string;
  prompt: string;
  aspect?: ImageAspect;
  filename?: string;
  timeoutSec?: number;
}

export interface EnqueueCrossVerifyRequest {
  caller: CallerName;
  source: RequestSource;
  target?: AgentName;
  model?: string;
  /** Caller's own estimate; used only when the model is chosen automatically. */
  difficulty?: Difficulty;
  claim: string;
  /** The user's own request, word for word. */
  originalRequest?: string;
  cwd: string;
  files?: string[];
  diff?: string;
  timeoutSec?: number;
}

export interface EnqueueAskRequest {
  caller: CallerName;
  source: RequestSource;
  target: AgentName;
  model?: string;
  /** Caller's own estimate; used only when the model is chosen automatically. */
  difficulty?: Difficulty;
  prompt: string;
  timeoutSec?: number;
}

type PendingTask =
  | {
      kind: 'cross_verify';
      jobId: string;
      req: EnqueueCrossVerifyRequest;
      target: AgentName;
      model: string;
      routing: Routing | null;
      timeoutSec: number;
      resolveDone: (job: JobRecord) => void;
    }
  | {
      kind: 'ask';
      jobId: string;
      req: EnqueueAskRequest;
      target: AgentName;
      model: string;
      routing: Routing | null;
      timeoutSec: number;
      resolveDone: (job: JobRecord) => void;
    }
  | {
      kind: 'image';
      jobId: string;
      req: EnqueueImageRequest;
      target: 'antigravity';
      model: string;
      aspect: ImageAspect;
      timeoutSec: number;
      resolveDone: (job: JobRecord) => void;
    };

interface Runners {
  runAskAgent: typeof runAskAgent;
  runCrossVerify: typeof runCrossVerify;
  runGenerateImage: typeof runGenerateImage;
  fetchAgyUsage: typeof fetchAgyUsage;
}

export class OrchestratorQueue extends EventEmitter {
  private readonly store: JobStore;
  private maxConcurrency: number;
  private readonly queue: PendingTask[] = [];
  private readonly activeAborts = new Map<string, (reason?: 'cancelled' | 'shutdown') => Promise<void>>();
  private readonly activePromises = new Set<Promise<void>>();
  private activeCount = 0;
  private activeAgyCount = 0;
  private readonly runners: Runners;
  overloadRetryMs = OVERLOAD_RETRY_MS;
  private shuttingDown = false;
  /** Model set in Settings for this kind of request; 'auto' or undefined means: choose per request. */
  configuredModel: (kind: 'cross_verify' | 'ask' | 'image', target: AgentName) => string | undefined = () => undefined;
  /** Time limit set in Settings, for requests that do not name one. */
  configuredTimeoutSec: () => number = () => DEFAULT_TIMEOUT_SEC;
  claudeAuth: () => ClaudeAuth = () => 'account';
  /** Runs before each request to agy: null when its tool guard works, otherwise the reason to refuse. */
  confirmGuard: () => Promise<string | null> = async () => null;
  /** Running requests the user has cancelled, so that no further attempt starts. */
  private readonly cancelled = new Set<string>();

  constructor(store: JobStore, maxConcurrency = DEFAULT_MAX_CONCURRENCY, runners: Partial<Runners> = {}) {
    super();
    this.runners = { runAskAgent, runCrossVerify, runGenerateImage, fetchAgyUsage, ...runners };
    this.store = store;
    this.maxConcurrency = maxConcurrency;
  }

  setMaxConcurrency(n: number): void {
    this.maxConcurrency = Math.min(4, Math.max(1, Math.floor(n)));
    this.emitStats();
    this.drain();
  }

  getStats() {
    return {
      maxConcurrency: this.maxConcurrency,
      activeCount: this.activeCount,
      activeAgyCount: this.activeAgyCount,
      pendingCount: this.queue.length,
    };
  }

  private emitStats(): void {
    this.emit('stats', this.getStats());
  }

  isAgyRunning(): boolean {
    return this.activeAgyCount > 0;
  }

  private normalizeTimeout(raw: number | undefined): number {
    if (raw === undefined || Number.isNaN(raw)) return this.configuredTimeoutSec();
    if (raw < 1) return 1;
    if (raw > MAX_TIMEOUT_SEC) {
      throw new Error(`timeoutSec cannot be more than ${MAX_TIMEOUT_SEC} seconds (received: ${raw})`);
    }
    return Math.floor(raw);
  }

  /** Checked by who answers, not by who asks; it also keeps command-line flags out of the model name. */
  private checkModel(target: AgentName, model: string): void {
    const valid = target === 'antigravity' ? /^gemini-[\w.-]+$/ : /^(sonnet|opus|haiku|fable|claude-[\w.[\]-]+)$/;
    if (valid.test(model)) return;
    throw new Error(target === 'antigravity'
      ? `INVALID_MODEL: For Antigravity, the model must start with "gemini-" (received: "${model}").`
      : `INVALID_MODEL: For Claude, use "sonnet", "opus" or a "claude-..." model (received: "${model}").`);
  }

  private quotaTight(target: AgentName): boolean {
    // The limits belong to the subscription; an API key does not use them.
    if (target === 'claude' && this.claudeAuth() === 'apiKey') return false;
    return isQuotaTight(this.store.getAllRateLimits()[target]);
  }

  private resolveModel(
    kind: 'cross_verify' | 'ask',
    target: AgentName,
    requested: string | undefined,
    assess: () => { difficulty: Difficulty; reasons: string[] }
  ): { model: string; routing: Routing | null } {
    const wanted = requested?.trim() || this.configuredModel(kind, target) || AUTO_MODEL;
    if (wanted !== AUTO_MODEL) return { model: wanted, routing: null };
    const { difficulty, reasons } = assess();
    const route = pickRoute(target, difficulty, this.quotaTight(target));
    return { model: route.model, routing: { auto: true, difficulty, reasons, effort: route.effort, attempts: [] } };
  }

  private verificationKey(target: AgentName, model: string, req: EnqueueCrossVerifyRequest): string | null {
    return contentKey(target, model, req.claim, req.cwd || '', req.files, req.diff, req.originalRequest);
  }

  /** How thorough a finished verification was, as an index in DIFFICULTIES. A fixed model meets any request. */
  private levelOf(job: JobRecord): number {
    if (!job.routing_json) return DIFFICULTIES.length;
    try {
      const routing = JSON.parse(job.routing_json) as Routing;
      const level = DIFFICULTIES.indexOf(routing.difficulty) + (routing.attempts.length > 1 ? 1 : 0);
      const hard = DIFFICULTIES.indexOf('hard');
      // Done on a lighter model to spare the quota: enough only while the same model would be chosen again.
      const chosenNow = pickRoute(job.target, 'hard', this.quotaTight(job.target)).model;
      const lighter = pickRoute(job.target, 'hard', true).model;
      const used = routing.attempts.at(-1)?.model ?? job.model;
      return level >= hard && used === lighter && used !== chosenNow ? hard - 1 : level;
    } catch {
      return -1;
    }
  }

  /** What would run, without running it. */
  preview(kind: 'cross_verify' | 'ask', target: AgentName, req: { text: string; cwd?: string; files?: string[]; diff?: string }) {
    return this.resolveModel(kind, target, AUTO_MODEL, () =>
      assessDifficulty({ kind, text: req.text, material: kind === 'ask' ? undefined : estimateMaterial(req.cwd || '', req.files, req.diff) })
    );
  }

  enqueueCrossVerify(req: EnqueueCrossVerifyRequest): { job: JobRecord; done: Promise<JobRecord>; reused?: boolean } {
    if (this.shuttingDown) throw new Error('The orchestrator is shutting down.');

    const hasFiles = Array.isArray(req.files) && req.files.length > 0;
    const hasDiff = typeof req.diff === 'string' && req.diff.trim().length > 0;
    if (!hasFiles && !hasDiff) throw new Error('Send at least one file or a diff');

    if (hasDiff) {
      const sensitive = findSensitivePathInDiff(req.diff!);
      if (sensitive) throw new Error(`Refused sensitive file in diff: ${sensitive}`);
    }

    if (req.source === 'mcp' && req.caller === 'antigravity' && this.isAgyRunning()) {
      throw new Error(HOP_LIMIT);
    }

    const target: AgentName =
      req.target ?? (req.caller === 'claude' ? 'antigravity' : req.caller === 'antigravity' ? 'claude' : 'antigravity');

    if (req.source === 'mcp' && req.caller === target) {
      throw new Error(`SELF_CALL: Through MCP, "${req.caller}" cannot call itself.`);
    }

    const { model, routing } = this.resolveModel('cross_verify', target, req.model, () =>
      assessDifficulty({ kind: 'cross_verify', text: req.claim, material: estimateMaterial(req.cwd || '', req.files, req.diff), hint: req.difficulty })
    );
    this.checkModel(target, model);

    const key = this.verificationKey(target, routing ? AUTO_MODEL : model, req);
    // Agents often re-check unchanged code. A request from the UI, or with a model named, always runs.
    if (key && req.source === 'mcp' && !req.model?.trim()) {
      const needed = routing ? DIFFICULTIES.indexOf(routing.difficulty) : 0;
      const previous = this.store.findReusable(key, new Date(Date.now() - REUSE_WINDOW_MS).toISOString()).find((j) => this.levelOf(j) >= needed);
      if (previous) return { job: previous, done: Promise.resolve(previous), reused: true };
    }

    const timeoutSec = this.normalizeTimeout(req.timeoutSec);
    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();

    const job: JobRecord = {
      id: jobId,
      caller: req.caller,
      target,
      source: req.source,
      type: 'cross_verify',
      model,
      status: 'pending',
      cwd: req.cwd || '',
      prompt: req.claim,
      claim: req.claim,
      original_request: req.originalRequest?.trim() || null,
      files_json: hasFiles ? JSON.stringify(req.files) : null,
      diff_present: hasDiff ? 1 : 0,
      diff_text: hasDiff ? req.diff! : null,
      response_text: null,
      structured_json: null,
      verdict: null,
      denied_actions_json: null,
      usage_json: null,
      context_json: null,
      hashes_ok: null,
      error: null,
      duration_ms: null,
      pid: null,
      output_image_path: null,
      image_meta_json: null,
      routing_json: routing ? JSON.stringify(routing) : null,
      content_key: key,
      created_at: now,
      started_at: null,
      finished_at: null,
    };

    this.store.insert(job);
    this.emit('job', job);

    let resolveDone!: (j: JobRecord) => void;
    const done = new Promise<JobRecord>((resolve) => { resolveDone = resolve; });

    this.queue.push({ kind: 'cross_verify', jobId, req, target, model, routing, timeoutSec, resolveDone });
    this.emitStats();
    this.drain();

    return { job, done };
  }

  enqueueAsk(req: EnqueueAskRequest): { job: JobRecord; done: Promise<JobRecord> } {
    if (this.shuttingDown) throw new Error('The orchestrator is shutting down.');

    if (req.source === 'mcp' && req.caller === 'antigravity' && this.isAgyRunning()) {
      throw new Error(HOP_LIMIT);
    }

    if (req.source === 'mcp' && req.caller === req.target) {
      throw new Error(`SELF_CALL: Through MCP, "${req.caller}" cannot call itself.`);
    }

    const { model, routing } = this.resolveModel('ask', req.target, req.model, () =>
      assessDifficulty({ kind: 'ask', text: req.prompt, hint: req.difficulty })
    );
    this.checkModel(req.target, model);

    const timeoutSec = this.normalizeTimeout(req.timeoutSec);
    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();

    const job: JobRecord = {
      id: jobId,
      caller: req.caller,
      target: req.target,
      source: req.source,
      type: 'ask',
      model,
      status: 'pending',
      cwd: '',
      prompt: req.prompt,
      claim: null,
      files_json: null,
      diff_present: 0,
      diff_text: null,
      response_text: null,
      structured_json: null,
      verdict: null,
      denied_actions_json: null,
      usage_json: null,
      context_json: null,
      hashes_ok: null,
      error: null,
      duration_ms: null,
      pid: null,
      output_image_path: null,
      image_meta_json: null,
      routing_json: routing ? JSON.stringify(routing) : null,
      created_at: now,
      started_at: null,
      finished_at: null,
    };

    this.store.insert(job);
    this.emit('job', job);

    let resolveDone!: (j: JobRecord) => void;
    const done = new Promise<JobRecord>((resolve) => { resolveDone = resolve; });

    this.queue.push({ kind: 'ask', jobId, req, target: req.target, model, routing, timeoutSec, resolveDone });
    this.emitStats();
    this.drain();

    return { job, done };
  }

  enqueueGenerateImage(req: EnqueueImageRequest): { job: JobRecord; done: Promise<JobRecord> } {
    if (this.shuttingDown) throw new Error('The orchestrator is shutting down.');
    if (!req.prompt.trim() || req.prompt.length > 4000) {
      throw new Error('The image prompt must have 1 to 4000 characters.');
    }
    const aspect: ImageAspect = req.aspect && VALID_ASPECTS.includes(req.aspect) ? req.aspect : '1:1';
    const safeName = sanitizeBaseFilename(req.filename);
    if (!safeName.ok) throw new Error(safeName.error);

    if (req.source === 'mcp' && req.caller === 'antigravity') {
      throw new Error('SELF_CALL: Antigravity are propriul tool de imagine.');
    }

    const model = req.model?.trim() || this.configuredModel('image', 'antigravity') || DEFAULT_AGY_MODEL;
    this.checkModel('antigravity', model);

    const timeoutSec = this.normalizeTimeout(req.timeoutSec);
    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();

    const job: JobRecord = {
      id: jobId,
      caller: req.caller,
      target: 'antigravity',
      source: req.source,
      type: 'image',
      model,
      status: 'pending',
      cwd: '',
      prompt: req.prompt.trim(),
      claim: null,
      files_json: null,
      diff_present: 0,
      diff_text: null,
      response_text: null,
      structured_json: null,
      verdict: null,
      denied_actions_json: null,
      usage_json: null,
      context_json: null,
      hashes_ok: null,
      error: null,
      duration_ms: null,
      pid: null,
      output_image_path: null,
      image_meta_json: JSON.stringify({ aspect, filename: req.filename || undefined }),
      routing_json: null,
      created_at: now,
      started_at: null,
      finished_at: null,
    };

    this.store.insert(job);
    this.emit('job', job);

    let resolveDone!: (j: JobRecord) => void;
    const done = new Promise<JobRecord>((resolve) => { resolveDone = resolve; });

    this.queue.push({ kind: 'image', jobId, req, target: 'antigravity', model, aspect, timeoutSec, resolveDone });
    this.emitStats();
    this.drain();

    return { job, done };
  }

  cancel(jobId: string): JobRecord | null {
    const existing = this.store.get(jobId);
    if (!existing) return null;

    if (existing.status === 'pending') {
      const idx = this.queue.findIndex((t) => t.jobId === jobId);
      if (idx !== -1) {
        const [task] = this.queue.splice(idx, 1);
        const updated = this.store.update(jobId, {
          status: 'cancelled',
          error: 'Cancelled before it started',
          finished_at: new Date().toISOString(),
        })!;
        this.emit('job', updated);
        this.emitStats();
        task.resolveDone(updated);
        return updated;
      }
    }

    if (existing.status === 'running') {
      this.cancelled.add(jobId);
      const killFn = this.activeAborts.get(jobId);
      if (killFn) void killFn('cancelled');
      return this.store.get(jobId);
    }

    return existing;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const now = new Date().toISOString();

    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      const updated = this.store.update(task.jobId, {
        status: 'error',
        error: 'interrupted (orchestrator stopped)',
        pid: null,
        finished_at: now,
      })!;
      this.emit('job', updated);
      task.resolveDone(updated);
    }
    this.emitStats();

    const abortFns = Array.from(this.activeAborts.values());
    await Promise.allSettled(abortFns.map((fn) => fn('shutdown')));
    await Promise.allSettled(Array.from(this.activePromises));
  }

  private drain(): void {
    if (this.shuttingDown) return;
    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.activeCount++;
      if (task.target === 'antigravity') this.activeAgyCount++;
      this.emitStats();

      const p = this.executeTask(task).finally(() => {
        this.activePromises.delete(p);
      });
      this.activePromises.add(p);
    }
  }

  private async runTask(task: PendingTask): Promise<RunOutput> {
    const control = {
      onPid: (pid: number | null) => {
        const updated = this.store.update(task.jobId, { pid });
        if (updated) this.emit('job', updated);
      },
      registerAbort: (killFn: (reason?: 'cancelled' | 'shutdown') => Promise<void>) => {
        this.activeAborts.set(task.jobId, killFn);
        if (this.cancelled.has(task.jobId)) void killFn('cancelled');
        else if (this.shuttingDown) void killFn('shutdown');
      },
    };
    const mayContinue = () => !this.shuttingDown && !this.cancelled.has(task.jobId);
    if (task.target === 'antigravity') {
      const startedAt = Date.now();
      // The check is shared with other requests, so a cancelled one only stops waiting for it.
      const stopped = new Promise<{ stopped: 'cancelled' | 'shutdown' }>((resolve) => {
        control.registerAbort(async (reason = 'cancelled') => resolve({ stopped: reason }));
      });
      const guard = await Promise.race([stopped, this.confirmGuard().then((error) => ({ error }))]);
      if ('stopped' in guard) return abortToOutput(guard.stopped, '', '', Date.now() - startedAt, null);
      if (guard.error) throw new Error(guard.error);
    }
    if (task.kind === 'image') {
      const generate = () => this.runners.runGenerateImage({
        jobId: task.jobId, model: task.model, prompt: task.req.prompt, aspect: task.aspect,
        filename: task.req.filename, timeoutSec: task.timeoutSec, ...control,
      });
      const failure = (r: RunOutput) => (r.status === 'error' ? classifyImageFailure(`${r.error ?? ''}\n${r.responseText ?? ''}`) : null);
      let res = await generate();
      if (failure(res) === 'overloaded' && mayContinue()) {
        const stopped = await new Promise<'cancelled' | 'shutdown' | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), this.overloadRetryMs);
          control.registerAbort(async (reason = 'cancelled') => { clearTimeout(timer); resolve(reason); });
        });
        if (stopped) {
          return { ...res, status: stopped === 'cancelled' ? 'cancelled' : 'error', error: stopped === 'cancelled' ? 'Cancelled' : 'interrupted (orchestrator stopped)' };
        }
        const second = await generate();
        res = { ...second, usage: addUsage(res.usage, second.usage), durationMs: res.durationMs + second.durationMs };
      }
      const kind = failure(res);
      if (!kind) return res;
      const why = kind === 'quota' ? 'IMAGE_QUOTA: The Nano Banana image limit has been reached.' : 'IMAGE_OVERLOADED: Nano Banana is overloaded, also on the second attempt.';
      return { ...res, error: `${why} You can continue in Gemini web from the Agent Orchestrator app. Details: ${(res.error ?? '').slice(0, 600)}` };
    }

    const { routing } = task;
    const claudeAuth = this.claudeAuth(); // the same for both attempts
    const run = (model: string, effort: string | undefined) =>
      task.kind === 'cross_verify'
        ? this.runners.runCrossVerify({
            jobId: task.jobId, target: task.target, model, effort, claim: task.req.claim, originalRequest: task.req.originalRequest, cwd: task.req.cwd,
            files: task.req.files, diff: task.req.diff, timeoutSec: task.timeoutSec, claudeAuth, ...control,
          })
        : this.runners.runAskAgent({
            jobId: task.jobId, target: task.target, model, effort, prompt: task.req.prompt,
            timeoutSec: task.timeoutSec, claudeAuth, ...control,
          });

    const first = await run(task.model, routing?.effort);
    if (!routing) return first;
    const record = (res: RunOutput, model: string, effort: string) => {
      routing.attempts.push({ model, effort, verdict: res.verdict?.verdict ?? null, status: res.status, tokens: tokenCounts(res.usage).total, usage: res.usage ?? undefined });
      this.store.update(task.jobId, { model, routing_json: JSON.stringify(routing) });
    };
    record(first, task.model, routing.effort);

    const quotaTight = first.rateLimits && claudeAuth !== 'apiKey' ? isQuotaTight(first.rateLimits) : this.quotaTight(task.target);
    const next = task.kind === 'cross_verify' && mayContinue()
      ? nextDifficulty(routing.difficulty, {
          status: first.status,
          verdict: first.verdict?.verdict ?? null,
          summary: first.verdict?.summary ?? null,
          invalidOutput: first.status === 'error' && (first.error ?? '').startsWith('Invalid structured_output'),
        }, quotaTight)
      : null;
    if (!next) return first;

    const route = pickRoute(task.target, next, quotaTight);
    const second = await run(route.model, route.effort);
    const total = { usage: addUsage(first.usage, second.usage), durationMs: first.durationMs + second.durationMs, rateLimits: second.rateLimits ?? first.rateLimits };
    // Keep a usable first answer if the stronger model failed; a cancellation always wins.
    const keepFirst = first.status === 'completed' && (second.status === 'error' || second.status === 'timeout');
    record(second, route.model, route.effort);
    if (keepFirst) {
      this.store.update(task.jobId, { model: task.model });
      return { ...first, ...total, hashesOk: second.hashesOk === false ? false : first.hashesOk };
    }
    routing.effort = route.effort;
    this.store.update(task.jobId, { routing_json: JSON.stringify(routing) });
    return { ...second, ...total };
  }

  private async executeTask(task: PendingTask): Promise<void> {
    const started = this.store.update(task.jobId, {
      status: 'running',
      started_at: new Date().toISOString(),
      // The files may have changed while the request was waiting; the key must describe what is really checked.
      ...(task.kind === 'cross_verify' ? { content_key: this.verificationKey(task.target, task.routing ? AUTO_MODEL : task.model, task.req) } : {}),
    });
    if (started) this.emit('job', started);

    let finalJob: JobRecord;
    try {
      const res = await this.runTask(task);

      finalJob = this.store.update(task.jobId, {
        status: res.status,
        prompt: res.prompt || (task.kind === 'cross_verify' ? task.req.claim : task.req.prompt),
        response_text: res.responseText,
        structured_json: res.verdict ? JSON.stringify(res.verdict) : null,
        verdict: res.verdict?.verdict ?? null,
        denied_actions_json: res.deniedActions ? JSON.stringify(res.deniedActions) : null,
        usage_json: res.usage ? JSON.stringify(res.usage) : null,
        context_json: res.contextInfo ? JSON.stringify(res.contextInfo) : null,
        output_image_path: res.outputImagePath ?? null,
        image_meta_json: res.imageMeta ? JSON.stringify(res.imageMeta) : (task.kind === 'image' ? JSON.stringify({ aspect: task.aspect, filename: task.req.filename || undefined }) : null),
        hashes_ok: res.hashesOk === null ? null : res.hashesOk ? 1 : 0,
        error: res.error,
        duration_ms: res.durationMs,
        pid: null,
        finished_at: new Date().toISOString(),
      })!;

      if (res.rateLimits) {
        this.store.saveRateLimits(res.rateLimits.agent, res.rateLimits, res.rateLimits.updatedAt);
        this.emit('rate_limits', this.store.getAllRateLimits());
      } else if (task.target === 'antigravity') {
        void this.runners.fetchAgyUsage().then((rl) => {
          if (rl && !this.shuttingDown) {
            this.store.saveRateLimits('antigravity', rl, rl.updatedAt);
            this.emit('rate_limits', this.store.getAllRateLimits());
          }
        }).catch(() => {}); // only the limits shown stay older
      }
    } catch (err) {
      finalJob = this.store.update(task.jobId, {
        status: 'error',
        error: (err as Error).message,
        pid: null,
        finished_at: new Date().toISOString(),
      })!;
    } finally {
      this.activeAborts.delete(task.jobId);
      this.cancelled.delete(task.jobId);
      this.activeCount--;
      if (task.target === 'antigravity') this.activeAgyCount--;
      this.emitStats();
    }

    this.emit('job', finalJob);
    task.resolveDone(finalJob);
    this.drain();
  }
}
