import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  AGY_MODELS,
  AUTH_COOKIE_NAME,
  CLAUDE_MODELS,
  DATA_DIR,
  DEFAULT_CLAUDE_MODEL,
  HOST,
  OUTPUT_DIR,
  PORT,
  TOKEN_PATH,
  WEB_DIST_DIR,
  loadOrCreateToken,
  resolveAgyExe,
  resolveClaudeExe,
  TMP_DIR,
} from './config.js';
import { estimateCostUsd, PRICES_AS_OF, tokenCounts } from './cost.js';
import { JobStore, type AgentName, type CallerName, type JobRecord, type RequestSource } from './db.js';
import {
  detectImageInfo,
  isStrictlyInsideDir,
  MAX_IMAGE_BYTES,
  sanitizeBaseFilename,
  saveToOutput,
  VALID_ASPECTS,
  type ImageAspect,
} from './images.js';
import { isNetworkPath } from './files.js';
import { openExplorer } from './process.js';
import { OrchestratorQueue } from './queue.js';
import { asksAboutUnsentFiles, DIFFICULTIES, type Difficulty } from './router.js';
import {
  DEFAULT_SETTINGS,
  checkAgyStatus,
  checkClaudeStatus,
  checkMcpRegistrations,
  getStorageStats,
  moveFileToRecycleBin,
  validateSettingsPatch,
  type OrchestratorSettings,
} from './settings.js';
import { confirmAgyGuard, fetchAgyUsage, fetchClaudeUsage, getAgyIsolationState, runQuickAgyIsolationTest } from './usage.js';

function loadSettings(s: JobStore): OrchestratorSettings {
  return { ...DEFAULT_SETTINGS, ...(s.getSettings() as Partial<OrchestratorSettings>) };
}

const TOKEN = loadOrCreateToken();
/**
 * What the browser gets instead of the permanent token: cookies are shared by all ports of 127.0.0.1,
 * so another local site can receive this value. It is worthless after a restart.
 */
const UI_SESSION = crypto.randomBytes(32).toString('hex');
const store = new JobStore();
const initialSettings = loadSettings(store);
const queue = new OrchestratorQueue(store, initialSettings.maxConcurrency);
queue.configuredModel = (kind, target) => {
  const s = loadSettings(store);
  if (kind === 'image') return s.agyImageModel;
  if (target === 'claude') return kind === 'ask' ? s.claudeAskModel : s.claudeVerifyModel;
  return kind === 'ask' ? s.agyAskModel : s.agyVerifyModel;
};

queue.configuredTimeoutSec = () => loadSettings(store).timeoutSec;
queue.claudeAuth = () => loadSettings(store).claudeAuth;
queue.confirmGuard = confirmAgyGuard;

function readDifficulty(raw: unknown): Difficulty | undefined {
  return DIFFICULTIES.find((d) => d === raw);
}

let shuttingDown = false;
const sseClients = new Set<http.ServerResponse>();

function broadcast(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

queue.on('job', (job: JobRecord) => broadcast('job', serializeJob(job)));
queue.on('stats', (stats) => broadcast('stats', stats));
queue.on('rate_limits', (rateLimits) => broadcast('rate_limits', rateLimits));

async function refreshLimits(agent: AgentName): Promise<void> {
  const rl = await (agent === 'claude' ? fetchClaudeUsage() : fetchAgyUsage());
  if (rl && !shuttingDown) {
    store.saveRateLimits(agent, rl, rl.updatedAt);
    broadcast('rate_limits', store.getAllRateLimits());
  }
}

const LIMITS_MIN_AGE_MS = 60_000;
let limitsReadAt = 0;

/** Asked for by the UI while it is visible. Neither agent uses tokens for this, but each call starts two programs. */
async function refreshAllLimits(force: boolean): Promise<void> {
  if (!force && Date.now() - limitsReadAt < LIMITS_MIN_AGE_MS) return;
  limitsReadAt = Date.now();
  await Promise.all([refreshLimits('claude'), refreshLimits('antigravity')]);
}

const heartbeatTimer = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': heartbeat\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 15000);
heartbeatTimer.unref();

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

/** One damaged row must not break the whole list. */
function parseJson(raw: string | null | undefined): any {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** What each model consumed. An escalated request ran on two. */
function costParts(job: JobRecord): Array<{ model: string; usage: unknown; costUsd: number | null }> {
  const image = parseJson(job.image_meta_json);
  const attempts = ((parseJson(job.routing_json)?.attempts ?? []) as Array<{ model: string; usage?: unknown }>).filter((a) => a.usage);
  const parts = attempts.length > 0 ? attempts : [{ model: job.model, usage: parseJson(job.usage_json) }];
  return parts.map(({ model, usage }) => ({ model, usage, costUsd: estimateCostUsd({ model, usage, image }) }));
}

function sumCost(parts: Array<{ costUsd: number | null }>): number | null {
  const known = parts.flatMap((p) => (p.costUsd === null ? [] : [p.costUsd]));
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) : null;
}

function serializeJob(job: JobRecord) {
  return {
    ...job,
    files: parseJson(job.files_json) ?? [],
    structured_output: parseJson(job.structured_json),
    denied_actions: parseJson(job.denied_actions_json),
    usage: parseJson(job.usage_json),
    cost_usd: sumCost(costParts(job)),
    context_info: parseJson(job.context_json),
    routing: parseJson(job.routing_json),
    image_meta: parseJson(job.image_meta_json),
    diff_present: Boolean(job.diff_present),
    hashes_ok: job.hashes_ok === null ? null : Boolean(job.hashes_ok),
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}

function allowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return hostHeader === `127.0.0.1:${PORT}` || hostHeader === `localhost:${PORT}`;
}

function allowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  return originHeader === `http://127.0.0.1:${PORT}` || originHeader === `http://localhost:${PORT}`;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Ignore malformed cookie values set by other localhost ports
    }
  }
  return out;
}

function isAuthorized(req: http.IncomingMessage): boolean {
  const token = headerToken(req);
  if (token) return tokensEqual(token, TOKEN);
  return tokensEqual(parseCookies(req.headers.cookie)[AUTH_COOKIE_NAME] ?? '', UI_SESSION);
}

function headerToken(req: http.IncomingMessage): string | null {
  const xTok = req.headers['x-orchestrator-token'];
  if (typeof xTok === 'string' && xTok.trim()) return xTok.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function sessionCookieHeader(): string {
  return `${AUTH_COOKIE_NAME}=${UI_SESSION}; HttpOnly; SameSite=Strict; Path=/`;
}

async function readBinaryBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total <= maxBytes) chunks.push(chunk); // past the limit: drain, so the client still gets the answer
  }
  return total > maxBytes ? null : Buffer.concat(chunks);
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  const body = await readBinaryBody(req, maxBytes);
  if (!body) throw new HttpError(413, `The request is larger than ${maxBytes / 1024 / 1024} MB.`);
  const raw = body.toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'JSON body must be an object');
  return parsed as Record<string, unknown>;
}

function sendFile(res: http.ServerResponse, filePath: string, headers: http.OutgoingHttpHeaders): void {
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) sendJson(res, 404, { error: 'File not readable' });
    else res.destroy();
  });
  stream.on('open', (fd: number) => {
    // By descriptor: the file may be deleted meanwhile, and an exception here would stop the server.
    fs.fstat(fd, (err, st) => {
      if (err) { stream.destroy(err); return; }
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      if (res.req.method === 'HEAD') res.end(); // 'close' then ends the stream
      else stream.pipe(res);
    });
  });
  res.on('close', () => stream.destroy());
}

function serveStaticUi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
  if (!fs.existsSync(WEB_DIST_DIR)) {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Security-Policy': CSP_HEADER,
      'Set-Cookie': sessionCookieHeader(),
    });
    res.end('agent-orchestrator API is running. The UI build is missing (run npm --prefix web run build).');
    return;
  }

  const rootResolved = path.resolve(WEB_DIST_DIR);
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = path.resolve(rootResolved, relPath);

  if (candidate !== rootResolved && !candidate.startsWith(rootResolved + path.sep)) {
    sendJson(res, 403, { error: 'Forbidden path' });
    return;
  }

  let fileToServe = candidate;
  let isSpaFallback = false;
  if (!fs.existsSync(fileToServe) || !fs.statSync(fileToServe).isFile()) {
    // Only serve SPA fallback for extension-less navigation routes
    if (path.extname(relPath) !== '') {
      sendJson(res, 404, { error: 'Asset not found' });
      return;
    }
    fileToServe = path.join(rootResolved, 'index.html');
    isSpaFallback = true;
  }

  if (!fs.existsSync(fileToServe)) {
    sendJson(res, 404, { error: 'index.html missing' });
    return;
  }

  const ext = path.extname(fileToServe).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': contentType,
    'Content-Security-Policy': CSP_HEADER,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': isSpaFallback || ext === '.html' ? 'no-store' : 'public, max-age=3600',
  };

  if (isSpaFallback || pathname === '/' || ext === '.html') {
    headers['Set-Cookie'] = sessionCookieHeader();
  }

  sendFile(res, fileToServe, headers);
}

const server = http.createServer(async (req, res) => {
  try {
    if (!allowedHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden Host header' });
      return;
    }

    if (!allowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: 'Forbidden Origin header' });
      return;
    }

    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const pathname = url.pathname;

    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      serveStaticUi(req, res, pathname);
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized: missing or invalid orchestrator token' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, host: HOST, port: PORT, stats: queue.getStats() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const agyIsolation = await getAgyIsolationState();
      const settings = loadSettings(store);
      sendJson(res, 200, {
        ok: true,
        host: HOST,
        port: PORT,
        defaults: {
          claudeModel: DEFAULT_CLAUDE_MODEL,
          agyModel: settings.agyImageModel,
          timeoutSec: settings.timeoutSec,
        },
        settings,
        models: {
          claude: CLAUDE_MODELS,
          antigravity: AGY_MODELS,
        },
        agents: {
          claude: { path: resolveClaudeExe() },
          antigravity: { path: resolveAgyExe() },
        },
        recentCwds: store.listRecentCwds(10),
        rateLimits: store.getAllRateLimits(),
        agyIsolation,
        stats: queue.getStats(),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/consumption') {
      const daysParam = Number(url.searchParams.get('days') || 7);
      const days = daysParam === 1 ? 1 : daysParam === 30 ? 30 : 7;
      // Whole local days: "today" starts at midnight, not 24 hours ago.
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      start.setDate(start.getDate() - (days - 1));
      const since = start.toISOString();
      const rows = store.listJobsSince(since);

      const byAgent: Record<string, { jobs: number; input: number; cacheRead: number; cacheWrite: number; output: number }> = {};
      const byModel: Record<string, { agent: string; jobs: number; costUsd: number | null; input: number; cacheRead: number; cacheWrite: number; output: number }> = {};
      const byDay: Record<string, { day: string; claude: number; antigravity: number }> = {};
      let costTotal = 0;
      let costJobs = 0;
      const heaviest: Array<{ id: string; headline: string; target: string; model: string; costUsd: number | null; totalTokens: number; inputTokens: number; outputTokens: number; created_at: string }> = [];

      for (const j of rows) {
        if (!j.usage_json) continue;
        const u = parseJson(j.usage_json) as Record<string, unknown> | null;
        if (!u) continue;
        const { input: inp, cacheRead: cRead, cacheWrite: cWrite, output: out, total } = tokenCounts(u);
        const parts = costParts(j);
        const cost = sumCost(parts);
        if (cost !== null) { costTotal += cost; costJobs++; }

        const aRec = byAgent[j.target] ?? { jobs: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        aRec.jobs++; aRec.input += inp; aRec.cacheRead += cRead; aRec.cacheWrite += cWrite; aRec.output += out;
        byAgent[j.target] = aRec;

        const counted = new Set<string>(); // both attempts of a request may use the same model
        for (const part of parts) {
          const c = tokenCounts(part.usage);
          const mKey = `${j.target}:${part.model}`;
          const mRec = byModel[mKey] ?? { agent: j.target, jobs: 0, costUsd: null, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
          if (!counted.has(mKey)) mRec.jobs++;
          counted.add(mKey);
          mRec.input += c.input; mRec.cacheRead += c.cacheRead; mRec.cacheWrite += c.cacheWrite; mRec.output += c.output;
          if (part.costUsd !== null) mRec.costUsd = (mRec.costUsd ?? 0) + part.costUsd;
          byModel[mKey] = mRec;
        }

        const day = new Date(j.created_at).toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time
        const dRec = byDay[day] ?? { day, claude: 0, antigravity: 0 };
        if (j.target === 'claude') dRec.claude += total;
        else dRec.antigravity += total;
        byDay[day] = dRec;

        heaviest.push({
          id: j.id,
          headline: (j.claim || j.prompt || '').split(/\r?\n/)[0].slice(0, 80),
          target: j.target,
          model: j.model,
          costUsd: cost,
          totalTokens: total,
          inputTokens: inp + cRead + cWrite,
          outputTokens: out,
          created_at: j.created_at,
        });
      }

      heaviest.sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.totalTokens - a.totalTokens);
      sendJson(res, 200, {
        days,
        rateLimits: store.getAllRateLimits(),
        byAgent,
        byModel,
        byDay: Object.values(byDay).sort((a, b) => a.day.localeCompare(b.day)),
        cost: { totalUsd: costTotal, jobs: costJobs, pricesAsOf: PRICES_AS_OF },
        topJobs: heaviest.slice(0, 10),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/settings') {
      sendJson(res, 200, {
        settings: loadSettings(store),
        defaults: DEFAULT_SETTINGS,
        models: { claude: CLAUDE_MODELS, antigravity: AGY_MODELS },
      });
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const checked = validateSettingsPatch(body);
      if (!checked.ok) {
        sendJson(res, 400, { field: checked.field, error: checked.error });
        return;
      }
      store.saveSettings(checked.value as Record<string, unknown>);
      const next = loadSettings(store);
      queue.setMaxConcurrency(next.maxConcurrency);
      sendJson(res, 200, { settings: next, stats: queue.getStats() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/settings/reset') {
      store.resetSettings();
      const next = loadSettings(store);
      queue.setMaxConcurrency(next.maxConcurrency);
      sendJson(res, 200, { settings: next, stats: queue.getStats() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/agents/status') {
      const [claude, antigravity, agyIsolation] = await Promise.all([
        checkClaudeStatus(),
        checkAgyStatus(),
        getAgyIsolationState(),
      ]);
      sendJson(res, 200, {
        claude,
        antigravity,
        agyIsolation,
        mcpRegistrations: checkMcpRegistrations(),
        storage: getStorageStats(),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/agents/claude/test') {
      const claude = await checkClaudeStatus();
      sendJson(res, 200, { agent: 'claude', status: claude });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/agents/antigravity/test') {
      const [antigravity] = await Promise.all([checkAgyStatus(), refreshLimits('antigravity')]); // they share one agy call
      sendJson(res, 200, { agent: 'antigravity', status: antigravity, rateLimits: store.getAllRateLimits() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/data/open-folder') {
      const body = await readJsonBody(req);
      const targetDir = body.which === 'output' ? OUTPUT_DIR : DATA_DIR;
      fs.mkdirSync(targetDir, { recursive: true });
      openExplorer(path.resolve(targetDir));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/usage/refresh') {
      await refreshAllLimits(url.searchParams.get('force') === 'true');
      sendJson(res, 200, { rateLimits: store.getAllRateLimits() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/agy/verify-isolation') {
      const result = await runQuickAgyIsolationTest();
      const state = await getAgyIsolationState();
      sendJson(res, result.ok ? 200 : 500, { ...result, agyIsolation: state });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      res.write(`event: stats\ndata: ${JSON.stringify(queue.getStats())}\n\n`);
      res.write(`event: rate_limits\ndata: ${JSON.stringify(store.getAllRateLimits())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/images') {
      const images = store.listImages(Number(url.searchParams.get('limit')) || 100);
      sendJson(res, 200, { images: images.map(serializeJob) });
      return;
    }

    const imgFileMatch = pathname.match(/^\/api\/images\/([^/]+)\/file$/);
    if (req.method === 'GET' && imgFileMatch) {
      const job = store.get(imgFileMatch[1]);
      if (!job || job.type !== 'image' || !job.output_image_path) {
        sendJson(res, 404, { error: 'Image not found' });
        return;
      }
      if (!isStrictlyInsideDir(job.output_image_path, OUTPUT_DIR) || !fs.existsSync(job.output_image_path)) {
        sendJson(res, 404, { error: 'Image file missing or outside output/' });
        return;
      }
      const meta = (parseJson(job.image_meta_json) ?? {}) as { mime?: string };
      sendFile(res, job.output_image_path, {
        'Content-Type': meta.mime || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      });
      return;
    }

    const openFolderMatch = pathname.match(/^\/api\/images\/([^/]+)\/open-folder$/);
    if (req.method === 'POST' && openFolderMatch) {
      const job = store.get(openFolderMatch[1]);
      if (!job || job.type !== 'image' || !job.output_image_path) {
        sendJson(res, 404, { error: 'Image not found' });
        return;
      }
      if (!isStrictlyInsideDir(job.output_image_path, OUTPUT_DIR) || !fs.existsSync(job.output_image_path)) {
        sendJson(res, 404, { error: 'Image file missing or outside output/' });
        return;
      }
      const abs = path.resolve(job.output_image_path);
      openExplorer(`/select,${abs}`);
      sendJson(res, 200, { ok: true, path: abs });
      return;
    }

    // The user made the image in Gemini web after a failed request and brings it back to the gallery.
    const importMatch = pathname.match(/^\/api\/images\/([^/]+)\/import$/);
    if (req.method === 'POST' && importMatch) {
      const body = await readBinaryBody(req, MAX_IMAGE_BYTES);
      if (!body) {
        sendJson(res, 413, { error: 'The image is larger than 25 MB.' });
        return;
      }
      const job = store.get(importMatch[1]);
      if (!job || job.type !== 'image') {
        sendJson(res, 404, { error: 'The image request was not found.' });
        return;
      }
      if (job.status !== 'error' && job.status !== 'timeout') {
        sendJson(res, 409, { error: 'You can add an image only to a failed request.' });
        return;
      }
      const meta = (parseJson(job.image_meta_json) ?? {}) as { aspect?: string; filename?: string };
      fs.mkdirSync(TMP_DIR, { recursive: true });
      const tmpFile = path.join(TMP_DIR, `import-${crypto.randomUUID()}`);
      try {
        fs.writeFileSync(tmpFile, body);
        const info = detectImageInfo(tmpFile);
        if (!info.ok) {
          sendJson(res, 400, { error: info.error });
          return;
        }
        const safe = sanitizeBaseFilename(meta.filename);
        const dest = saveToOutput(tmpFile, safe.ok ? safe.base : `img-${Date.now()}`, info.ext);
        const updated = store.update(job.id, {
          status: 'completed',
          error: null,
          output_image_path: dest,
          image_meta_json: JSON.stringify({
            format: info.format, mime: info.mime, bytes: info.bytes, width: info.width, height: info.height,
            aspect: meta.aspect ?? '1:1', filename: path.basename(dest), origin: 'gemini-web',
          }),
        })!;
        queue.emit('job', updated);
        sendJson(res, 200, { job: serializeJob(updated) });
      } finally {
        fs.rmSync(tmpFile, { force: true });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/generate-image') {
      const body = await readJsonBody(req);
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        sendJson(res, 400, { error: 'prompt is required' });
        return;
      }
      const caller = (typeof body.caller === 'string' ? body.caller : 'user') as CallerName;
      if (!['claude', 'antigravity', 'user'].includes(caller)) {
        sendJson(res, 400, { error: 'caller must be claude | antigravity | user' });
        return;
      }
      const source = (typeof body.source === 'string' ? body.source : 'api') as RequestSource;
      if (!['api', 'mcp', 'ui'].includes(source)) {
        sendJson(res, 400, { error: 'source must be api | mcp | ui' });
        return;
      }
      const iso = await getAgyIsolationState();
      if (!iso.isVerified) {
        sendJson(res, 403, {
          error: `AGY_UNVERIFIED: agy (${iso.currentVersion || 'unknown version'}) has not passed the isolation test.`,
        });
        return;
      }
      const aspectRaw = typeof body.aspect === 'string' ? body.aspect : '1:1';
      if (!VALID_ASPECTS.includes(aspectRaw as ImageAspect)) {
        sendJson(res, 400, { error: `aspect must be one of: ${VALID_ASPECTS.join(', ')}` });
        return;
      }
      const filename = typeof body.filename === 'string' ? body.filename : undefined;
      const model = typeof body.model === 'string' ? body.model : undefined;
      const timeoutSec = typeof body.timeoutSec === 'number' ? body.timeoutSec : undefined;

      let enqueued;
      try {
        enqueued = queue.enqueueGenerateImage({
          caller,
          source,
          model,
          prompt,
          aspect: aspectRaw as ImageAspect,
          filename,
          timeoutSec,
        });
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
        return;
      }

      const wait = url.searchParams.get('wait') === 'true' || body.wait === true;
      if (wait) {
        const finalJob = await enqueued.done;
        const code = finalJob.status === 'completed' ? 200 : finalJob.status === 'timeout' ? 504 : 500;
        sendJson(res, code, { job: serializeJob(finalJob) });
        return;
      }
      sendJson(res, 202, { job: serializeJob(enqueued.job) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/jobs') {
      const jobs = store.list({
        agent: url.searchParams.get('agent') || undefined,
        type: url.searchParams.get('type') || undefined,
        verdict: url.searchParams.get('verdict') || undefined,
        status: url.searchParams.get('status') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
      });
      sendJson(res, 200, { jobs: jobs.map(serializeJob) });
      return;
    }

    const cancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const job = queue.cancel(cancelMatch[1]);
      if (!job) {
        sendJson(res, 404, { error: 'Job not found' });
        return;
      }
      sendJson(res, 200, { job: serializeJob(job) });
      return;
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (req.method === 'DELETE' && jobMatch) {
      const job = store.get(jobMatch[1]);
      if (!job) {
        sendJson(res, 404, { error: 'Job not found' });
        return;
      }
      if (job.status === 'pending' || job.status === 'running') {
        sendJson(res, 400, { error: 'You cannot delete an active request. Cancel it first.' });
        return;
      }
      const force = url.searchParams.get('force') === 'true';
      let recycled = false;
      if (job.type === 'image' && job.output_image_path && isStrictlyInsideDir(job.output_image_path, OUTPUT_DIR) && fs.existsSync(job.output_image_path)) {
        if (!force) {
          const rb = await moveFileToRecycleBin(job.output_image_path);
          if (!rb.ok) {
            sendJson(res, 500, {
              error: `Could not move it to the Recycle Bin: ${rb.error || 'unknown error'}`,
              canForceDelete: true,
            });
            return;
          }
          recycled = rb.recycled;
        } else {
          try {
            fs.unlinkSync(job.output_image_path);
          } catch (err) {
            sendJson(res, 500, { error: `Could not delete it permanently: ${(err as Error).message}` });
            return;
          }
        }
      }
      store.deleteJob(job.id);
      broadcast('job_deleted', { id: job.id });
      sendJson(res, 200, { ok: true, id: job.id, recycled, permanent: force });
      return;
    }
    if (req.method === 'GET' && jobMatch) {
      const job = store.get(jobMatch[1]);
      if (!job) {
        sendJson(res, 404, { error: 'Job not found' });
        return;
      }
      sendJson(res, 200, { job: serializeJob(job) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/cross-verify') {
      const body = await readJsonBody(req);
      const claim = typeof body.claim === 'string' ? body.claim.trim() : '';
      const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
      if (!claim) {
        sendJson(res, 400, { error: 'claim is required' });
        return;
      }

      const files = Array.isArray(body.files)
        ? body.files.map((f) => (typeof f === 'string' ? f.trim() : '')).filter(Boolean)
        : undefined;
      const diff = typeof body.diff === 'string' ? body.diff : undefined;
      const originalRequest = typeof body.originalRequest === 'string' ? body.originalRequest : undefined;
      const hasFiles = Boolean(files && files.length > 0);
      const hasDiff = Boolean(diff && diff.trim().length > 0);

      if (!hasFiles && !hasDiff) {
        sendJson(res, 400, { error: 'Send at least one file or a diff' });
        return;
      }
      if (hasFiles && !cwd) {
        sendJson(res, 400, { error: 'cwd is required when files are provided' });
        return;
      }
      if (hasFiles && (!path.isAbsolute(cwd) || isNetworkPath(cwd))) {
        sendJson(res, 400, { error: 'The project folder must be a full path on this computer, for example C:\\Projects\\my-app.' });
        return;
      }

      const caller = (typeof body.caller === 'string' ? body.caller : 'user') as CallerName;
      if (!['claude', 'antigravity', 'user'].includes(caller)) {
        sendJson(res, 400, { error: 'caller must be claude | antigravity | user' });
        return;
      }

      const source = (typeof body.source === 'string' ? body.source : 'api') as RequestSource;
      if (!['api', 'mcp', 'ui'].includes(source)) {
        sendJson(res, 400, { error: 'source must be api | mcp | ui' });
        return;
      }

      let target: AgentName | undefined;
      if (body.target !== undefined) {
        if (body.target !== 'claude' && body.target !== 'antigravity') {
          sendJson(res, 400, { error: 'target must be claude | antigravity' });
          return;
        }
        target = body.target;
      }

      const effectiveTarget: AgentName =
        target ?? (caller === 'claude' ? 'antigravity' : caller === 'antigravity' ? 'claude' : 'antigravity');
      if (effectiveTarget === 'antigravity') {
        const iso = await getAgyIsolationState();
        if (!iso.isVerified) {
          sendJson(res, 403, {
            error: `AGY_UNVERIFIED: agy (${iso.currentVersion || 'unknown version'}) has not passed the isolation test (last tested version: ${iso.verifiedVersion || 'none'}). Run the isolation test in Settings before sending requests to Antigravity.`,
          });
          return;
        }
      }

      const model = typeof body.model === 'string' ? body.model : undefined;
      const timeoutSec = typeof body.timeoutSec === 'number' ? body.timeoutSec : undefined;

      let enqueued;
      try {
        enqueued = queue.enqueueCrossVerify({
          caller,
          source,
          target,
          model,
          difficulty: readDifficulty(body.difficulty),
          claim,
          originalRequest,
          cwd,
          files,
          diff,
          timeoutSec,
        });
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
        return;
      }

      const wait = url.searchParams.get('wait') === 'true' || body.wait === true;
      if (wait) {
        const finalJob = await enqueued.done;
        const code = finalJob.status === 'completed' ? 200 : finalJob.status === 'timeout' ? 504 : 500;
        sendJson(res, code, { job: serializeJob(finalJob) });
        return;
      }

      sendJson(res, 202, { job: serializeJob(enqueued.job), reused: enqueued.reused === true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/estimate') {
      const body = await readJsonBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const kind = body.type === 'ask' ? 'ask' : 'cross_verify';
      const target = body.target === 'claude' ? 'claude' : 'antigravity';
      if (!text) {
        sendJson(res, 400, { error: 'text is required' });
        return;
      }
      const { model, routing } = queue.preview(kind, target, {
        text,
        cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        files: Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === 'string').slice(0, 200) : undefined,
        diff: typeof body.diff === 'string' ? body.diff : undefined,
      });
      sendJson(res, 200, { model, routing, unsentFiles: kind === 'ask' && asksAboutUnsentFiles(text) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ask') {
      const body = await readJsonBody(req);
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        sendJson(res, 400, { error: 'prompt is required' });
        return;
      }

      const caller = (typeof body.caller === 'string' ? body.caller : 'user') as CallerName;
      if (!['claude', 'antigravity', 'user'].includes(caller)) {
        sendJson(res, 400, { error: 'caller must be claude | antigravity | user' });
        return;
      }

      const source = (typeof body.source === 'string' ? body.source : 'api') as RequestSource;
      if (!['api', 'mcp', 'ui'].includes(source)) {
        sendJson(res, 400, { error: 'source must be api | mcp | ui' });
        return;
      }

      const target = body.target as AgentName;
      if (target !== 'claude' && target !== 'antigravity') {
        sendJson(res, 400, { error: 'target must be claude | antigravity' });
        return;
      }

      if (target === 'antigravity') {
        const iso = await getAgyIsolationState();
        if (!iso.isVerified) {
          sendJson(res, 403, {
            error: `AGY_UNVERIFIED: agy (${iso.currentVersion || 'unknown version'}) has not passed the isolation test (last tested version: ${iso.verifiedVersion || 'none'}). Run the isolation test in Settings before sending requests to Antigravity.`,
          });
          return;
        }
      }

      const model = typeof body.model === 'string' ? body.model : undefined;
      const timeoutSec = typeof body.timeoutSec === 'number' ? body.timeoutSec : undefined;

      let enqueued;
      try {
        enqueued = queue.enqueueAsk({
          caller,
          source,
          target,
          model,
          difficulty: readDifficulty(body.difficulty),
          prompt,
          timeoutSec,
        });
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
        return;
      }

      const wait = url.searchParams.get('wait') === 'true' || body.wait === true;
      if (wait) {
        const finalJob = await enqueued.done;
        const code = finalJob.status === 'completed' ? 200 : finalJob.status === 'timeout' ? 504 : 500;
        sendJson(res, code, { job: serializeJob(finalJob) });
        return;
      }

      sendJson(res, 202, { job: serializeJob(enqueued.job) });
      return;
    }

    sendJson(res, 404, { error: 'API route not found' });
  } catch (err) {
    if (res.headersSent) res.destroy();
    else sendJson(res, err instanceof HttpError ? err.status : 500, { error: (err as Error).message });
  }
});

server.on('error', (err: NodeJS.ErrnoException) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is already in use.` : `Server error: ${err.message}`);
  process.exit(1);
});

/** Folders left behind by a crash. They can hold copies of verified files. */
function sweepTmp(): void {
  for (const name of fs.existsSync(TMP_DIR) ? fs.readdirSync(TMP_DIR) : []) {
    if (/^(cv|ask|img|import)-[0-9a-f-]{36}$/.test(name)) {
      try { fs.rmSync(path.join(TMP_DIR, name), { recursive: true, force: true }); } catch { /* still in use */ }
    }
  }
}

server.listen(PORT, HOST, () => {
  // Only now is it certain that no other server is working with this data.
  const interrupted = store.markInterruptedOnStartup();
  sweepTmp();
  console.log(`agent-orchestrator listening on http://${HOST}:${PORT}`);
  console.log(`token file: ${TOKEN_PATH}`);
  if (interrupted > 0) {
    console.log(`marked ${interrupted} interrupted job(s) as error`);
  }
});

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeatTimer);
  for (const res of sseClients) {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
  sseClients.clear();
  await queue.shutdown();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => server.closeAllConnections(), 500).unref(); // time for the last answers to leave
  setTimeout(() => {
    store.close();
    process.exit(0);
  }, 3000).unref();
}

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});

// The desktop app starts this server with an IPC channel: it asks for a clean stop,
// and if the app itself disappears the server must not stay behind.
if (process.send) {
  process.on('message', (msg) => {
    if (msg === 'shutdown') void shutdown();
  });
  process.on('disconnect', () => {
    void shutdown();
  });
}
