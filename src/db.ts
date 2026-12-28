import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, ensureDirectories } from './config.js';

export type JobStatus = 'pending' | 'running' | 'completed' | 'error' | 'timeout' | 'cancelled';
export type JobType = 'cross_verify' | 'ask' | 'image';
export type AgentName = 'claude' | 'antigravity';
export type CallerName = 'claude' | 'antigravity' | 'user';
export type RequestSource = 'api' | 'mcp' | 'ui';

export interface JobRecord {
  id: string;
  caller: CallerName;
  target: AgentName;
  source: RequestSource;
  type: JobType;
  model: string;
  status: JobStatus;
  cwd: string;
  prompt: string;
  claim: string | null;
  original_request?: string | null;
  files_json: string | null;
  diff_present: number;
  diff_text: string | null;
  response_text: string | null;
  structured_json: string | null;
  verdict: string | null;
  denied_actions_json: string | null;
  usage_json: string | null;
  context_json: string | null;
  hashes_ok: number | null;
  error: string | null;
  duration_ms: number | null;
  pid: number | null;
  output_image_path: string | null;
  image_meta_json: string | null;
  routing_json: string | null;
  /** Hash of everything a verification depends on; lets agents reuse a recent identical one. */
  content_key?: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface JobFilters {
  agent?: string;
  type?: string;
  verdict?: string;
  status?: string;
  limit?: number;
}

/** SQLite refuses a fraction as a limit. */
const clampLimit = (n: number | undefined) => Math.min(Math.max(Math.trunc(Number(n)) || 100, 1), 500);

export class JobStore {
  private readonly db: DatabaseSync;

  constructor(dbPath = DB_PATH) {
    ensureDirectories();
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        caller TEXT NOT NULL,
        target TEXT NOT NULL,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        cwd TEXT NOT NULL,
        prompt TEXT NOT NULL,
        claim TEXT,
        files_json TEXT,
        diff_present INTEGER NOT NULL DEFAULT 0,
        diff_text TEXT,
        response_text TEXT,
        structured_json TEXT,
        verdict TEXT,
        denied_actions_json TEXT,
        usage_json TEXT,
        hashes_ok INTEGER,
        error TEXT,
        duration_ms INTEGER,
        pid INTEGER,
        output_image_path TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
    `);

    // Lightweight migration for existing DBs created before diff_text was added
    const cols = this.db.prepare('PRAGMA table_info(jobs)').all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'diff_text')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN diff_text TEXT;');
    }
    if (!cols.some((c) => c.name === 'context_json')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN context_json TEXT;');
    }
    if (!cols.some((c) => c.name === 'image_meta_json')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN image_meta_json TEXT;');
    }

    if (!cols.some((c) => c.name === 'routing_json')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN routing_json TEXT;');
    }
    if (!cols.some((c) => c.name === 'original_request')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN original_request TEXT;');
    }
    if (!cols.some((c) => c.name === 'content_key')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN content_key TEXT;');
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_jobs_content_key ON jobs(content_key, created_at DESC);
      CREATE TABLE IF NOT EXISTS rate_limits (
        agent TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
  }

  markInterruptedOnStartup(): number {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE jobs
       SET status = 'error',
           error = 'error: interrupted (orchestrator restarted)',
           pid = NULL,
           finished_at = ?
       WHERE status IN ('running', 'pending')`
    );
    const info = stmt.run(now);
    return Number(info.changes ?? 0);
  }

  insert(job: JobRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO jobs (
        id, caller, target, source, type, model, status, cwd, prompt, claim,
        files_json, diff_present, diff_text, response_text, structured_json, verdict,
        denied_actions_json, usage_json, context_json, hashes_ok, error, duration_ms, pid,
        output_image_path, image_meta_json, routing_json, content_key, original_request, created_at, started_at, finished_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);
    stmt.run(
      job.id, job.caller, job.target, job.source, job.type, job.model, job.status,
      job.cwd, job.prompt, job.claim, job.files_json, job.diff_present, job.diff_text,
      job.response_text, job.structured_json, job.verdict, job.denied_actions_json,
      job.usage_json, job.context_json, job.hashes_ok, job.error, job.duration_ms, job.pid,
      job.output_image_path, job.image_meta_json, job.routing_json ?? null, job.content_key ?? null, job.original_request ?? null, job.created_at, job.started_at, job.finished_at
    );
  }

  update(id: string, patch: Partial<JobRecord>): JobRecord | null {
    const keys = Object.keys(patch) as Array<keyof JobRecord>;
    if (keys.length === 0) return this.get(id);
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    const values = keys.map((k) => patch[k] ?? null);
    values.push(id);
    this.db.prepare(`UPDATE jobs SET ${sets} WHERE id = ?`).run(...values);
    return this.get(id);
  }

  get(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRecord | undefined;
    return row ?? null;
  }

  /** Newest first. */
  findReusable(contentKey: string, sinceIso: string): JobRecord[] {
    return this.db.prepare(
      `SELECT * FROM jobs
       WHERE content_key = ? AND created_at >= ? AND status = 'completed' AND verdict IN ('PASS', 'ISSUES') AND hashes_ok IS NOT 0
       ORDER BY created_at DESC LIMIT 20`
    ).all(contentKey, sinceIso) as unknown as JobRecord[];
  }

  list(filters: JobFilters = {}): JobRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters.agent) {
      clauses.push('(target = ? OR caller = ?)');
      params.push(filters.agent, filters.agent);
    }
    if (filters.type) {
      clauses.push('type = ?');
      params.push(filters.type);
    }
    if (filters.verdict) {
      clauses.push('verdict = ?');
      params.push(filters.verdict);
    }
    if (filters.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampLimit(filters.limit);
    params.push(limit);

    const stmt = this.db.prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`);
    return stmt.all(...params) as unknown as JobRecord[];
  }

  listRecentCwds(limit = 10): string[] {
    const stmt = this.db.prepare(
      `SELECT cwd, MAX(created_at) AS last_used
       FROM jobs
       WHERE cwd IS NOT NULL AND cwd != '' AND type = 'cross_verify'
       GROUP BY cwd
       ORDER BY last_used DESC
       LIMIT ?`
    );
    const rows = stmt.all(limit) as unknown as Array<{ cwd: string }>;
    return rows.map((r) => r.cwd);
  }

  saveRateLimits(agent: string, payload: unknown, updatedAt: string): void {
    this.db.prepare(`
      INSERT INTO rate_limits (agent, payload_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(agent) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at
    `).run(agent, JSON.stringify(payload), updatedAt);
  }

  getAllRateLimits(): Record<string, unknown> {
    const rows = this.db.prepare('SELECT agent, payload_json FROM rate_limits').all() as unknown as Array<{ agent: string; payload_json: string }>;
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        out[r.agent] = JSON.parse(r.payload_json);
      } catch {
        // ignore invalid row
      }
    }
    return out;
  }

  listJobsSince(sinceIso: string): JobRecord[] {
    const stmt = this.db.prepare('SELECT * FROM jobs WHERE created_at >= ? ORDER BY created_at DESC');
    return stmt.all(sinceIso) as unknown as JobRecord[];
  }

  listImages(limit = 100): JobRecord[] {
    const stmt = this.db.prepare(
      `SELECT * FROM jobs
       WHERE type = 'image' AND status = 'completed' AND output_image_path IS NOT NULL
       ORDER BY created_at DESC
       LIMIT ?`
    );
    return stmt.all(clampLimit(limit)) as unknown as JobRecord[];
  }

  getSettings(): Record<string, unknown> {
    const rows = this.db.prepare('SELECT key, value_json FROM settings').all() as unknown as Array<{ key: string; value_json: string }>;
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      try { out[r.key] = JSON.parse(r.value_json); } catch {}
    }
    return out;
  }

  saveSettings(patch: Record<string, unknown>): void {
    const stmt = this.db.prepare(`
      INSERT INTO settings (key, value_json) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
    `);
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) stmt.run(k, JSON.stringify(v));
    }
  }

  resetSettings(): void {
    this.db.exec('DELETE FROM settings');
  }

  deleteJob(id: string): boolean {
    const info = this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    return Number(info.changes ?? 0) > 0;
  }

  close(): void {
    this.db.close();
  }
}
