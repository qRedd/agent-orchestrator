import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { estimateCostUsd, tokenCounts } from '../dist/cost.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { JobStore } from '../dist/db.js';
import { resolveInputFile, uniqueName } from '../dist/files.js';
import { classifyImageFailure, detectImageInfo, sanitizeBaseFilename } from '../dist/images.js';
import { guardDecisions, parseAgyStreamJson, setupAgyImageSandbox, setupAgyNoReadSandbox } from '../dist/runners.js';
import { OrchestratorQueue } from '../dist/queue.js';
import { contentKey, addUsage, asksAboutUnsentFiles, assessDifficulty, isQuotaTight, nextDifficulty, pickRoute } from '../dist/router.js';
import { findSensitivePathInDiff, isSensitiveFilePath } from '../dist/schema.js';
import { validateSettingsPatch } from '../dist/settings.js';
import { parseClaudeUsage } from '../dist/usage.js';

const SERVER_JS = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const MCP_JS = fileURLToPath(new URL('../dist/mcp-client.js', import.meta.url));

test('filename validation rejects traversal, reserved Windows names, and bad chars', () => {
  assert.equal(sanitizeBaseFilename('..\\..\\x').ok, false);
  assert.equal(sanitizeBaseFilename('../secret').ok, false);
  assert.equal(sanitizeBaseFilename('a/b').ok, false);
  assert.equal(sanitizeBaseFilename('CON').ok, false);
  assert.equal(sanitizeBaseFilename('nul').ok, false);
  assert.equal(sanitizeBaseFilename('COM1').ok, false);
  assert.equal(sanitizeBaseFilename('bad name.png').ok, false);
  assert.equal(sanitizeBaseFilename('good-name_01').ok, true);
  assert.equal(sanitizeBaseFilename(undefined).ok, true);
});

test('sensitive file filter catches keys, env, npmrc, keystores, and service accounts', () => {
  const blocked = [
    '.env',
    'apps/api/.env.local',
    'certs/private.pem',
    'keys/server.key',
    'android/release.jks',
    'android/debug.keystore',
    'android/keystore.properties',
    '.npmrc',
    'config/service-account-prod.json',
    'C:\\Users\\x\\.ssh\\id_rsa',
  ];
  for (const p of blocked) {
    assert.equal(isSensitiveFilePath(p), true, `expected blocked: ${p}`);
  }
  assert.equal(isSensitiveFilePath('src/avg.js'), false);
  assert.equal(isSensitiveFilePath('README.md'), false);
});

test('diff header filter detects sensitive files in diff --git, ---/+++, and rename', () => {
  const d1 = `diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+A=2\n`;
  assert.ok(findSensitivePathInDiff(d1));

  const d2 = `diff --git a/a.txt b/b.txt\nrename from .npmrc\nrename to old.txt\n`;
  assert.ok(findSensitivePathInDiff(d2));

  const safeDiff = `diff --git a/src/avg.js b/src/avg.js\n--- a/src/avg.js\n+++ b/src/avg.js\n@@ -1 +1 @@\n-i<=a.length\n+i<a.length\n`;
  assert.equal(findSensitivePathInDiff(safeDiff), null);
});

test('settings validator enforces timeout (10-1800) and concurrency (1-4)', () => {
  assert.equal(validateSettingsPatch({ timeoutSec: 9 }).ok, false);
  assert.equal(validateSettingsPatch({ timeoutSec: 1801 }).ok, false);
  assert.equal(validateSettingsPatch({ timeoutSec: 300 }).ok, true);
  assert.equal(validateSettingsPatch({ maxConcurrency: 0 }).ok, false);
  assert.equal(validateSettingsPatch({ maxConcurrency: 5 }).ok, false);
  assert.equal(validateSettingsPatch({ maxConcurrency: 2 }).ok, true);
  assert.equal(validateSettingsPatch({ claudeVerifyModel: 'invalid' }).ok, false);
  assert.equal(validateSettingsPatch({ claudeVerifyModel: 'sonnet' }).ok, true);
});

test('queue enforces self-call, empty cross_verify, invalid claude-* model, and startup interrupted transition', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orch-unit-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const store = new JobStore(dbPath);
  const now = new Date().toISOString();

  try {
    // Seed running & pending rows -> startup marks both error/întrerupt
    for (const [id, st] of [['r1', 'running'], ['p1', 'pending']]) {
      store.insert({
        id, caller: 'user', target: 'claude', source: 'api', type: 'ask', model: 'sonnet',
        status: st, cwd: '', prompt: 'hi', claim: null, files_json: null, diff_present: 0,
        diff_text: null, response_text: null, structured_json: null, verdict: null,
        denied_actions_json: null, usage_json: null, context_json: null, hashes_ok: null,
        error: null, duration_ms: null, pid: null, output_image_path: null, image_meta_json: null,
        created_at: now, started_at: null, finished_at: null,
      });
    }
    const count = store.markInterruptedOnStartup();
    assert.equal(count, 2);
    assert.equal(store.get('r1').status, 'error');
    assert.equal(store.get('p1').status, 'error');

    const queue = new OrchestratorQueue(store, 2);
    assert.throws(() => queue.enqueueCrossVerify({ caller: 'user', source: 'api', claim: 'x', cwd: tmpDir }), /at least one file/);
    assert.throws(() => queue.enqueueAsk({ caller: 'claude', source: 'mcp', target: 'claude', prompt: 'x' }), /SELF_CALL/);
    assert.throws(() => queue.enqueueAsk({ caller: 'claude', source: 'mcp', target: 'antigravity', model: 'claude-opus-4', prompt: 'x' }), /INVALID_MODEL/);
    assert.throws(() => queue.enqueueGenerateImage({ caller: 'antigravity', source: 'mcp', prompt: 'cube' }), /SELF_CALL/);

    // Live concurrency update works
    queue.setMaxConcurrency(1);
    assert.equal(queue.getStats().maxConcurrency, 1);

    // Settings persistence
    store.saveSettings({ maxConcurrency: 3, timeoutSec: 120 });
    assert.equal(store.getSettings().maxConcurrency, 3);
    assert.equal(store.getSettings().timeoutSec, 120);
    store.resetSettings();
    assert.deepEqual(store.getSettings(), {});
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function rawHttpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('server enforces token, Host, and Origin on temporary port and data dir', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orch-http-'));
  const dataDir = path.join(tmpRoot, 'data');
  const outDir = path.join(tmpRoot, 'output');
  const tmpDir = path.join(tmpRoot, 'tmp');
  const port = await freePort();

  const proc = spawn(process.execPath, [SERVER_JS], {
    env: {
      ...process.env,
      ORCH_PORT: String(port),
      ORCH_DATA_DIR: dataDir,
      ORCH_OUTPUT_DIR: outDir,
      ORCH_TMP_DIR: tmpDir,
    },
    shell: false,
    windowsHide: true,
  });

  try {
    const tokPath = path.join(dataDir, 'auth-token');
    let token = '';
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(tokPath)) {
        token = fs.readFileSync(tokPath, 'utf8').trim();
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(token.length >= 24, 'token file should be created in temp data dir');

    // Wait for server listen
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await rawHttpGet(port, '/api/health', { Host: `127.0.0.1:${port}`, 'x-orchestrator-token': token });
        if (r.status === 200) { ready = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'ephemeral orchestrator server should become ready');

    const noTok = await rawHttpGet(port, '/api/health', { Host: `127.0.0.1:${port}` });
    assert.equal(noTok.status, 401);

    const badTok = await rawHttpGet(port, '/api/health', { Host: `127.0.0.1:${port}`, 'x-orchestrator-token': 'wrong-token' });
    assert.equal(badTok.status, 401);

    const badOrigin = await rawHttpGet(port, '/api/health', {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.example',
      'x-orchestrator-token': token,
    });
    assert.equal(badOrigin.status, 403);

    const badHost = await rawHttpGet(port, '/api/health', {
      Host: `evil.example:${port}`,
      'x-orchestrator-token': token,
    });
    assert.equal(badHost.status, 403);

    const ok = await rawHttpGet(port, '/api/health', {
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      'x-orchestrator-token': token,
    });
    assert.equal(ok.status, 200);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => { proc.kill('SIGKILL'); resolve(); }, 3000);
      proc.on('close', () => { clearTimeout(t); resolve(); });
    });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('router grades difficulty from topic, size and hint, with Romanian diacritics', () => {
  const cv = (text, material, hint) => assessDifficulty({ kind: 'cross_verify', text, material, hint }).difficulty;
  assert.equal(cv('Funcția avg returnează media aritmetică pentru un array nevid.', { tokens: 24, files: 1 }), 'simple');
  assert.equal(cv('Funcția tratează toate cazurile.', { tokens: 3000, files: 2 }), 'normal');
  assert.equal(cv('Autentificarea nu permite SQL injection.', { tokens: 500, files: 1 }), 'hard');
  assert.equal(cv('Nu există condiții de concurență.', { tokens: 500, files: 1 }), 'normal');
  assert.equal(cv('Butonul are textul corect.', { tokens: 30000, files: 12 }), 'hard');
  assert.equal(cv('Butonul are textul corect.', { tokens: 100, files: 1 }, 'hard'), 'hard');
  assert.equal(cv('Tokenul JWT expiră corect.', { tokens: 100, files: 1 }, 'simple'), 'normal', 'a hint cannot make a sensitive topic simple');
  assert.equal(assessDifficulty({ kind: 'ask', text: 'Care e capitala Franței?' }).difficulty, 'simple');
  assert.ok(!assessDifficulty({ kind: 'ask', text: 'Explică template-ul din componenta mea' }).reasons.some((r) => r.includes('sensitive')), 'no match inside other words');
});

test('short questions are graded by what they ask for, not by length', () => {
  const cases = {
    simple: ['Care e capitala Franței?', 'Ce înseamnă HTTP 409?', 'Cât face 12% din 480?', 'Tradu în engleză: bună dimineața', 'What is a closure?', 'Cum se scrie corect „niciun”?'],
    normal: ['Explică-mi closures', 'Fă-mi un plan de lansare', 'De ce nu merge build-ul?', 'Scrie o funcție de sortare', 'Compară SQLite WAL cu JSONL', 'Optimizează bucla asta', 'Ajută-mă', 'Cum funcționează JWT?'],
    hard: ['fa-mi un aduit la tot jocul', 'Fă-mi un audit la tot jocul', 'audit', 'Verifică întregul proiect', 'Review the entire codebase', 'Fă un joc complet', 'Ce probleme are tot codul?', 'Rescrie aplicația de la zero', 'Analizează securitatea și concurența'],
  };
  for (const [want, texts] of Object.entries(cases)) {
    for (const text of texts) assert.equal(assessDifficulty({ kind: 'ask', text }).difficulty, want, text);
  }
  assert.equal(assessDifficulty({ kind: 'ask', text: 'Audit la tot jocul', hint: 'simple' }).difficulty, 'normal');
  assert.equal(asksAboutUnsentFiles('fa-mi un aduit la tot jocul'), true);
  assert.equal(asksAboutUnsentFiles('Ce face src/queue.ts?'), true);
  assert.equal(asksAboutUnsentFiles('Ce înseamnă HTTP 409?'), false);
  assert.equal(asksAboutUnsentFiles('Ce face codul?\n```js\nlet a = 1\n```'), false);
});

test('router spares quota and escalates once, only when it can help', () => {
  assert.deepEqual(pickRoute('claude', 'hard', false), { model: 'opus', effort: 'high' });
  assert.deepEqual(pickRoute('claude', 'hard', true), { model: 'sonnet', effort: 'high' });
  const future = new Date(Date.now() + 3600e3).toISOString();
  const past = new Date(Date.now() - 1000).toISOString();
  assert.equal(isQuotaTight({ weekly: { utilizationPct: 83, resetsAt: future } }), true);
  assert.equal(isQuotaTight({ weekly: { utilizationPct: 83, resetsAt: past } }), false);
  assert.equal(isQuotaTight(undefined), false);
  const undecided = { status: 'completed', verdict: 'INCONCLUSIVE', summary: 'Nu pot decide.', invalidOutput: false };
  assert.equal(nextDifficulty('simple', undecided, false), 'normal');
  assert.equal(nextDifficulty('normal', undecided, false), 'hard');
  assert.equal(nextDifficulty('hard', undecided, false), null);
  assert.equal(nextDifficulty('simple', undecided, true), null);
  assert.equal(nextDifficulty('simple', { ...undecided, summary: 'MISSING MATERIAL: lipsește db.ts' }, false), null);
  assert.equal(nextDifficulty('simple', { ...undecided, verdict: 'PASS' }, false), null);
  assert.deepEqual(addUsage({ input_tokens: 5, output_tokens: 1 }, { input_tokens: 7, output_tokens: 2 }), { input_tokens: 12, output_tokens: 3 });
});

test('automatic cross_verify escalates once, sums usage, and respects a model set in Settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orch-route-'));
  const store = new JobStore(path.join(dir, 'db.sqlite'));
  const calls = [];
  const verdict = (v) => ({
    ok: true, status: 'completed', prompt: 'p', responseText: v, verdict: { verdict: v, summary: 's', issues: [] }, deniedActions: null,
    usage: { input_tokens: 100, output_tokens: 10 }, contextInfo: null, rateLimits: null, hashesOk: true, error: null, durationMs: 5,
  });
  const queue = new OrchestratorQueue(store, 1, {
    runCrossVerify: async (i) => { calls.push(`${i.model}/${i.effort}`); return verdict(calls.length === 1 ? 'INCONCLUSIVE' : 'PASS'); },
  });
  const req = { caller: 'user', source: 'api', target: 'claude', claim: 'Suma este corectă.', cwd: dir, diff: '+ a' };
  try {
    const job = await queue.enqueueCrossVerify(req).done;
    assert.deepEqual(calls, ['sonnet/low', 'sonnet/medium']);
    assert.equal(job.verdict, 'PASS');
    assert.equal(JSON.parse(job.usage_json).input_tokens, 200);
    const routing = JSON.parse(job.routing_json);
    assert.equal(routing.effort, 'medium');
    assert.deepEqual(routing.attempts.map((a) => a.tokens), [110, 110]);

    queue.configuredModel = () => 'opus';
    const fixed = await queue.enqueueCrossVerify(req).done;
    assert.equal(calls.at(-1), 'opus/undefined');
    assert.equal(fixed.routing_json, null);
    const explicit = await queue.enqueueCrossVerify({ ...req, model: 'auto' }).done;
    assert.equal(explicit.model, 'sonnet', "'auto' in the request wins over Settings");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agents reuse an identical recent verification; changed files, UI requests and named models run again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orch-reuse-'));
  const store = new JobStore(path.join(dir, 'db.sqlite'));
  let calls = 0;
  let verdict = 'PASS';
  const queue = new OrchestratorQueue(store, 1, {
    runCrossVerify: async () => {
      calls++;
      return { ok: true, status: 'completed', prompt: 'p', responseText: '', verdict: { verdict, summary: 'MISSING MATERIAL: x', issues: [] }, deniedActions: null, usage: null, contextInfo: null, rateLimits: null, hashesOk: true, error: null, durationMs: 1 };
    },
  });
  const req = { caller: 'antigravity', source: 'mcp', target: 'claude', claim: 'Suma este corectă.', cwd: dir, files: ['a.js'] };
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'a + b');
    const first = await queue.enqueueCrossVerify(req).done;
    const again = queue.enqueueCrossVerify(req);
    assert.equal(again.reused, true);
    assert.equal(again.job.id, first.id);
    assert.equal(calls, 1);
    await queue.enqueueCrossVerify({ ...req, source: 'ui', caller: 'user' }).done;
    await queue.enqueueCrossVerify({ ...req, model: 'opus' }).done;
    await queue.enqueueCrossVerify({ ...req, claim: 'Altă afirmație.' }).done;
    assert.equal(calls, 4);
    fs.writeFileSync(path.join(dir, 'a.js'), 'a - b');
    verdict = 'INCONCLUSIVE';
    await queue.enqueueCrossVerify(req).done;
    assert.equal(calls, 5, 'changed file runs again');
    await queue.enqueueCrossVerify(req).done;
    assert.equal(calls, 6, 'an inconclusive result is never reused');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cost: cached input is counted once and priced per agent', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  const agy = { input_tokens: 12326, output_tokens: 1292, thinking_tokens: 449, cache_read_tokens: 9115, total_tokens: 13618 };
  assert.deepEqual(tokenCounts(agy), { input: 3211, cacheRead: 9115, cacheWrite: 0, output: 1292, total: 13618 });
  near(estimateCostUsd({ model: 'gemini-4-neon-high', usage: agy }), (3211 * 3 + 9115 * 0.15 + 1292 * 15) / 1e6);
  const claude = { input_tokens: 4, cache_creation_input_tokens: 993, cache_read_input_tokens: 11313, output_tokens: 500, cache_creation: { ephemeral_1h_input_tokens: 993 } };
  near(estimateCostUsd({ model: 'sonnet', usage: claude }), (4 * 2 + 993 * 4 + 11313 * 0.1 + 500 * 10) / 1e6);
  near(estimateCostUsd({ model: 'opus', usage: { ...claude, total_cost_usd: 0.5 } }), 0.5);
  const u = { input_tokens: 1000, output_tokens: 0 };
  near(estimateCostUsd({ model: 'gemini-4-neon-high', usage: u, image: { width: 1024, height: 1024, bytes: 9 } }), 0.003 + 0.0336);
  near(estimateCostUsd({ model: 'gemini-4-neon-high', usage: u, image: { width: 1024, height: 1024, bytes: 9, origin: 'gemini-web' } }), 0.003);
  assert.equal(estimateCostUsd({ model: 'gemini-9-necunoscut', usage: u }), null);
  assert.equal(estimateCostUsd({ model: 'sonnet', usage: null }), null);
});

test('image failures: classify, retry once when overloaded, explain when quota is used up', async () => {
  assert.equal(classifyImageFailure('429 RESOURCE_EXHAUSTED: Quota exceeded'), 'quota');
  assert.equal(classifyImageFailure('Limita zilnică a fost atinsă.'), 'quota');
  assert.equal(classifyImageFailure('503 UNAVAILABLE: The model is overloaded'), 'overloaded');
  assert.equal(classifyImageFailure('Modelul este suprasolicitat'), 'overloaded');
  assert.equal(classifyImageFailure('HTTP 503 UNAVAILABLE: No capacity available for model gemini-nano-banana-3 on the server'), 'overloaded');
  assert.equal(classifyImageFailure('Input file paths are not allowed'), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orch-img-'));
  const store = new JobStore(path.join(dir, 'db.sqlite'));
  const fail = (error) => ({ ok: false, status: 'error', prompt: 'p', responseText: null, verdict: null, deniedActions: null, usage: null, contextInfo: null, rateLimits: null, hashesOk: null, error, durationMs: 1 });
  let answers = [];
  let calls = 0;
  const queue = new OrchestratorQueue(store, 1, { fetchAgyUsage: async () => null, runGenerateImage: async () => { calls++; return answers.shift(); } });
  queue.overloadRetryMs = 5;
  const req = { caller: 'user', source: 'api', prompt: 'un far', aspect: '16:9', filename: 'far' };
  try {
    answers = [fail('503 overloaded'), { ...fail(null), ok: true, status: 'completed' }];
    assert.equal((await queue.enqueueGenerateImage(req).done).status, 'completed');
    assert.equal(calls, 2);

    calls = 0;
    answers = [fail('quota exceeded')];
    const quota = await queue.enqueueGenerateImage(req).done;
    assert.equal(calls, 1, 'no retry when the quota is used up');
    assert.match(quota.error, /^IMAGE_QUOTA/);
    assert.deepEqual(JSON.parse(quota.image_meta_json), { aspect: '16:9', filename: 'far' });

    calls = 0;
    queue.overloadRetryMs = 60_000;
    answers = [fail('503 overloaded')];
    const { job, done } = queue.enqueueGenerateImage(req);
    await new Promise((r) => setTimeout(r, 30));
    queue.cancel(job.id);
    assert.equal((await done).status, 'cancelled', 'can be cancelled while waiting to retry');
    assert.equal(calls, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(t, name, beforeDelete) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ag-orch-${name}-`));
  t.after(() => { beforeDelete?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

test('input files: secrets stay out, also behind links, streams and other names', (t) => {
  const root = tempDir(t, 'files');
  const cwd = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.mkdirSync(path.join(outside, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'a');
  fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(outside, 'b.js'), 'b');
  fs.writeFileSync(path.join(outside, '.ssh', 'config'), 'x');
  fs.symlinkSync(outside, path.join(cwd, 'linked'), 'junction');
  fs.symlinkSync(path.join(outside, '.ssh'), path.join(root, 'innocent'), 'junction');
  fs.symlinkSync(path.join(cwd, 'src'), path.join(cwd, 'inner'), 'junction');

  assert.equal(resolveInputFile(cwd, 'src/a.js').ok, true);
  assert.equal(resolveInputFile(cwd, 'inner/a.js').ok, true, 'a link that stays in the project is fine');
  assert.equal(resolveInputFile(cwd, path.join(outside, 'b.js')).ok, true, 'an explicit outside path is allowed');
  assert.match(resolveInputFile(cwd, 'linked/b.js').error, /leaves the project/);
  assert.match(resolveInputFile(cwd, path.join(root, 'innocent', 'config')).error, /sensitive/);
  assert.match(resolveInputFile(cwd, '.env').error, /sensitive/);
  assert.match(resolveInputFile(cwd, '.env::$DATA').error, /sensitive/);
  assert.equal(resolveInputFile(cwd, 'src').ok, false);
  assert.equal(resolveInputFile(cwd, 'missing.js').ok, false);
  for (const p of ['.claude/.credentials.json', '.claude.json', '.git-credentials', '.netrc', '.pypirc', '.gemini/oauth_creds.json', 'x.ppk', 'v.kdbx', 'id_ecdsa', '.envrc', 'vpn/home.ovpn', 'AuthKey.p8', '.htpasswd', 'terraform.tfstate.backup', 'data/orchestrator.sqlite-wal', '.docker/config.json']) {
    assert.equal(isSensitiveFilePath(p), true, p);
  }
  for (const p of ['.claude/skills/a/SKILL.md', 'src/environment.ts', 'src/credentialsForm.tsx', 'config.json']) assert.equal(isSensitiveFilePath(p), false, p);

  assert.equal(contentKey('claude', 'auto', 'x', cwd, ['.env'], undefined), null, 'a refused file is not even hashed');
  const key = (files, model = 'auto') => contentKey('claude', model, 'x', cwd, files, undefined);
  assert.equal(key(['src/a.js', path.join(outside, 'b.js')]), key([path.join(outside, 'b.js'), 'src/a.js']), 'order does not matter');
  assert.notEqual(key(['src/a.js']), key(['src/a.js'], 'opus'));

  const used = new Set();
  assert.deepEqual(['a.js', 'src/a.js', 'A.js', 'src/a.js', 'src'].map((n) => uniqueName(n, used)), ['a.js', 'src/a.js', '1-A.js', 'src/1-a.js', '1-src']);

  for (const p of ['\\\\server\\share\\a.js', '//server/share/a.js', '\\\\?\\C:\\a.js']) assert.match(resolveInputFile(cwd, p).error, /network path/, p);
  assert.match(resolveInputFile('\\\\server\\share', 'a.js').error, /network path/);
  fs.writeFileSync(path.join(cwd, '..notes.txt'), 'x');
  assert.equal(resolveInputFile(cwd, '..notes.txt').ok, true);
  for (const d of ['diff --git a/my dir/.env.local b/my dir/x', 'Binary files a/my dir/k.pem and b/my dir/k.pem differ']) assert.ok(findSensitivePathInDiff(d), d);
  assert.equal(findSensitivePathInDiff('diff --git a/my dir/a.js b/my dir/a.js'), null);
});

test('tool guard: only the listed tools, only the known image parameters, and a trace of each call', (t) => {
  const dir = tempDir(t, 'hook');
  const textDir = tempDir(t, 'hook-text');
  setupAgyImageSandbox(dir);
  setupAgyNoReadSandbox(textDir);
  // Started the way agy does it: the command from the documented place in hooks.json, in the folder of that file.
  const decide = (payload, where = dir) => {
    const config = JSON.parse(fs.readFileSync(path.join(where, '.agents', 'hooks.json'), 'utf8'));
    const { command } = config['bridge-guard'].PreToolUse[0].hooks[0];
    const r = spawnSync(command, { shell: true, cwd: path.join(where, '.agents'), input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).decision;
  };
  const call = (name, args = {}, where) => decide({ toolCall: { name, args }, stepIdx: 2 }, where);
  assert.equal(call('generate_image', { Prompt: 'Un ecran cu // TODO și C:/cale, profil: simplu', ImageName: 'far_1', AspectRatio: '16:9' }), 'allow');
  assert.deepEqual(guardDecisions(dir), ['allow generate_image']);
  assert.equal(call('generate_image', { Prompt: 'x', ImagePaths: [], AspectRatio: '' }), 'allow', 'optional parameters without a value');
  for (const args of [{ Prompt: 'x', ImagePaths: ['a.png'] }, { Prompt: 'x', image: '\\Users\\a.png' }, { Prompt: 'x', ref: 'a.png' }, { Prompt: 'x', ImageName: '../a' }, { Prompt: { file: 'a' } }, []]) {
    assert.equal(call('generate_image', args), 'deny', JSON.stringify(args));
  }
  assert.equal(call('view_file', { AbsolutePath: 'C:\\a' }), 'deny');
  assert.equal(decide('not json'), 'deny');
  assert.equal(call('finish', {}, textDir), 'allow');
  assert.equal(call('generate_image', { Prompt: 'x' }, textDir), 'deny');
});

test('agy output: finish is normal, any other tool is a violation', () => {
  const line = (su) => JSON.stringify({ event: 'step_update', step_update: su });
  const done = JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } });
  assert.deepEqual(parseAgyStreamJson([line({ tool_name: 'finish' }), done].join('\n')), { result: { status: 'SUCCESS' }, forbiddenToolSteps: [], doneTools: [] });
  assert.deepEqual(parseAgyStreamJson(line({ tool_call: { name: 'finish' } })).forbiddenToolSteps, []);
  assert.deepEqual(parseAgyStreamJson(line({ tool_call: { name: 'run_command' } }), ['generate_image', 'finish']).forbiddenToolSteps, ['run_command']);
  assert.deepEqual(parseAgyStreamJson(line({ tool_name: 'generate_image', state: 'DONE' }), ['generate_image']).doneTools, ['generate_image']);
  assert.deepEqual(parseAgyStreamJson([line({ tool_name: 'view_file' }), done].join('\n')).forbiddenToolSteps, ['view_file']);
});

test('Claude limits are read from the /usage text', () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = new Date(2026, 11, 30, 23, 0);
  const local = (...d) => new Date(...d).toISOString();
  const read = (session, week) => parseClaudeUsage(`Intro\n\nCurrent session: ${session}\nCurrent week (all models): ${week}\nLast 24h · 97% other`, now);
  const a = read(`36% used · 1h 9m of 5h · resets 1:10am (${zone})`, `92% used · day 4 of 7 · resets Jan 2, 12pm (${zone})`);
  assert.deepEqual([a.fiveHour.utilizationPct, a.fiveHour.resetsAt, a.fiveHour.status], [36, local(2026, 11, 31, 1, 10), 'ok']);
  assert.deepEqual([a.weekly.utilizationPct, a.weekly.resetsAt, a.weekly.status], [92, local(2027, 0, 2, 12, 0), 'warning']);
  assert.equal(read('0% used', '5% used · resets Dec 31, 12am (Mars/Base)').weekly.resetsAt, null, 'another time zone is not guessed');
  assert.equal(read(`5% used · resets Dec 31, 12am (${zone})`, '').fiveHour.resetsAt, local(2026, 11, 31, 0, 0));
  const newYear = parseClaudeUsage(`Current session: 5% used · resets Dec 31, 11:59pm (${zone})`, new Date(2027, 0, 1, 0, 1));
  assert.equal(newYear.fiveHour.resetsAt, local(2026, 11, 31, 23, 59));
  assert.equal(parseClaudeUsage('Please log in'), null);
});

test('JPEG size is found past padding and markers without a length', (t) => {
  const file = path.join(tempDir(t, 'jpg'), 'a.jpg');
  const sof = [0xff, 0xc0, 0, 17, 8, 0x01, 0x2c, 0x02, 0x58, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xff, 0xff, 0x01, ...sof]));
  const info = detectImageInfo(file);
  assert.deepEqual([info.width, info.height], [600, 300]);
});

test('queue uses Settings, checks the model by target, and keeps a verdict when files change meanwhile', async (t) => {
  const dir = tempDir(t, 'settings', () => store.close());
  const store = new JobStore(path.join(dir, 'db.sqlite'));
  const calls = [];
  let hashesOk = true;
  const done = (extra = {}) => ({ ok: true, status: 'completed', prompt: 'p', responseText: 'r', verdict: null, deniedActions: null, usage: null, contextInfo: null, rateLimits: null, hashesOk: null, error: null, durationMs: 1, ...extra });
  const queue = new OrchestratorQueue(store, 1, {
    fetchAgyUsage: async () => null,
    runGenerateImage: async (i) => { calls.push(i); return done(); },
    runAskAgent: async (i) => { calls.push(i); return done(); },
    runCrossVerify: async (i) => { calls.push(i); return done({ hashesOk, verdict: { verdict: 'PASS', summary: 's', issues: [] } }); },
  });
  queue.configuredTimeoutSec = () => 77;
  queue.configuredModel = (kind) => (kind === 'image' ? 'gemini-4-carbon-high' : undefined);
  await queue.enqueueGenerateImage({ caller: 'user', source: 'ui', prompt: 'x' }).done;
  assert.deepEqual([calls[0].model, calls[0].timeoutSec], ['gemini-4-carbon-high', 77]);
  await queue.enqueueAsk({ caller: 'user', source: 'ui', target: 'claude', prompt: 'x', timeoutSec: 20 }).done;
  assert.equal(calls[1].timeoutSec, 20);

  const ask = (caller, target, model) => () => queue.enqueueAsk({ caller, source: 'api', target, model, prompt: 'x' });
  assert.throws(ask('user', 'antigravity', 'sonnet'), /INVALID_MODEL/);
  assert.throws(ask('antigravity', 'claude', 'gemini-4-neon-high'), /INVALID_MODEL/);
  assert.throws(ask('user', 'claude', '--dangerously-skip-permissions'), /INVALID_MODEL/);

  fs.writeFileSync(path.join(dir, 'a.js'), 'a');
  const req = { caller: 'antigravity', source: 'mcp', target: 'claude', claim: 'Suma este corectă.', cwd: dir, files: ['a.js'] };
  hashesOk = false;
  const changed = await queue.enqueueCrossVerify(req).done;
  assert.deepEqual([changed.status, changed.verdict, changed.hashes_ok], ['completed', 'PASS', 0]);
  hashesOk = true;
  const fresh = queue.enqueueCrossVerify(req);
  assert.ok(!fresh.reused, 'a verdict about changed files is not reused');
  await fresh.done;
  assert.equal(queue.enqueueCrossVerify(req).reused, true);

  // Without a hint, the difficulty that would be chosen now decides; a newer, lighter result does not hide a better one.
  const risky = { ...req, claim: 'Autentificarea și plata sunt corecte.' };
  assert.equal(JSON.parse((await queue.enqueueCrossVerify({ ...risky, difficulty: 'simple' }).done).routing_json).difficulty, 'normal');
  const thorough = queue.enqueueCrossVerify(risky);
  assert.ok(!thorough.reused);
  await thorough.done;
  store.insert({ ...store.get(thorough.job.id), id: 'lighter', created_at: new Date(Date.now() + 1000).toISOString(), routing_json: JSON.stringify({ difficulty: 'simple', attempts: [] }) });
  assert.equal(queue.enqueueCrossVerify(risky).job.id, thorough.job.id);

  // A hard check done on a lighter model to spare the quota counts as hard only while the quota is still low.
  const spared = { ...req, target: 'claude', caller: 'antigravity', claim: 'Împărțirea este corectă.', difficulty: 'hard' };
  const quota = (pct) => store.saveRateLimits('claude', { agent: 'claude', fiveHour: null, weekly: { utilizationPct: pct, resetsAt: null }, updatedAt: '', source: '' }, new Date().toISOString());
  quota(90);
  assert.equal((await queue.enqueueCrossVerify(spared).done).model, 'sonnet');
  assert.equal(queue.enqueueCrossVerify(spared).reused, true);
  quota(10);
  const full = queue.enqueueCrossVerify(spared);
  assert.ok(!full.reused);
  assert.equal((await full.done).model, 'opus');
  assert.equal(queue.enqueueCrossVerify(spared).reused, true);

  // An API key does not use the limits of the subscription.
  quota(95);
  queue.claudeAuth = () => 'apiKey';
  assert.equal((await queue.enqueueCrossVerify({ ...spared, claim: 'Scăderea este corectă.' }).done).model, 'opus');
  assert.equal(calls.at(-1).claudeAuth, 'apiKey');
  queue.claudeAuth = () => 'account';
  quota(10);

  // Settings changed while the request was waiting: the result keeps the key of the model that really ran.
  const waiting = queue.enqueueCrossVerify({ ...req, claim: 'Diferența este corectă.' });
  const second = queue.enqueueCrossVerify({ ...req, claim: 'Produsul este corect.' });
  queue.configuredModel = () => 'opus';
  await Promise.all([waiting.done, second.done]);
  assert.ok(!queue.enqueueCrossVerify({ ...req, claim: 'Produsul este corect.' }).reused);
  queue.configuredModel = () => undefined;
  assert.equal(queue.enqueueCrossVerify({ ...req, claim: 'Produsul este corect.' }).reused, true);

  const harder = queue.enqueueCrossVerify({ ...req, difficulty: 'hard' });
  assert.ok(!harder.reused, 'a simple check does not answer a request for a hard one');
  await harder.done;
  assert.equal(assessDifficulty({ kind: 'cross_verify', text: 'ok', material: { tokens: 9000, files: 1 }, hint: 'simple' }).difficulty, 'normal');
});

test('server: UI session, import, delete, usage per model and the MCP client', async (t) => {
  const root = tempDir(t, 'srv');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(path.join(root, 'tmp', 'cv-00000000-0000-0000-0000-000000000000'), { recursive: true });
  const seed = new JobStore(path.join(dataDir, 'orchestrator.sqlite'));
  const base = {
    caller: 'user', target: 'antigravity', source: 'ui', status: 'error', cwd: '', prompt: 'far', claim: null, files_json: null, diff_present: 0, diff_text: null,
    response_text: null, structured_json: null, verdict: null, denied_actions_json: null, usage_json: null, context_json: null, hashes_ok: null, error: 'x', duration_ms: 1,
    pid: null, output_image_path: null, image_meta_json: null, routing_json: null, created_at: new Date().toISOString(), started_at: null, finished_at: null,
  };
  const usage = (n) => ({ input_tokens: n, output_tokens: 0 });
  seed.insert({ ...base, id: 'img', type: 'image', model: 'gemini-4-neon-high', image_meta_json: '{"aspect":"1:1","filename":"far"}' });
  seed.insert({ ...base, id: 'esc', type: 'cross_verify', target: 'claude', model: 'opus', status: 'completed', error: null, usage_json: JSON.stringify(usage(3000)),
    routing_json: JSON.stringify({ auto: true, difficulty: 'normal', reasons: [], effort: 'high', attempts: [{ model: 'sonnet', effort: 'medium', tokens: 1000, usage: usage(1000) }, { model: 'opus', effort: 'high', tokens: 2000, usage: usage(2000) }] }) });
  // Same model twice, and a second attempt that ended without reporting any usage.
  seed.insert({ ...base, id: 'same', type: 'cross_verify', target: 'claude', model: 'opus', status: 'timeout', usage_json: JSON.stringify(usage(100)),
    routing_json: JSON.stringify({ auto: true, difficulty: 'simple', reasons: [], effort: 'high', attempts: [{ model: 'haiku', effort: 'low', tokens: 60, usage: usage(60) }, { model: 'haiku', effort: 'medium', tokens: 40, usage: usage(40) }, { model: 'opus', effort: 'high', tokens: 0 }] }) });
  seed.insert({ ...base, id: 'bad', type: 'ask', model: 'sonnet', target: 'claude', usage_json: '{broken', status: 'cancelled', error: 'Anulat' });
  seed.close();

  const port = await freePort();
  const env = { ...process.env, ORCH_PORT: String(port), ORCH_DATA_DIR: dataDir, ORCH_OUTPUT_DIR: path.join(root, 'out'), ORCH_TMP_DIR: path.join(root, 'tmp') };
  const start = async () => {
    const p = spawn(process.execPath, [SERVER_JS], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) return p;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('server did not start');
  };
  const stop = (p) => new Promise((resolve) => { p.once('exit', resolve); p.send('shutdown'); });
  let proc = await start();
  let client;
  try {
    const token = fs.readFileSync(path.join(dataDir, 'auth-token'), 'utf8').trim();
    const call = (p, init = {}) => fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers: { 'x-orchestrator-token': token, ...init.headers } });
    assert.deepEqual(fs.readdirSync(path.join(root, 'tmp')), [], 'folders left by a crash are removed');

    const cookie = (await fetch(`http://127.0.0.1:${port}/`)).headers.get('set-cookie').split(';')[0];
    assert.ok(!cookie.includes(token), 'the cookie does not hold the permanent token');
    const withCookie = (value) => fetch(`http://127.0.0.1:${port}/api/health`, { headers: { cookie: value } }).then((r) => r.status);
    assert.equal(await withCookie(cookie), 200);
    assert.equal(await withCookie(`${cookie.split('=')[0]}=${token}`), 401);

    const { jobs } = await (await call('/api/jobs')).json();
    assert.equal(jobs.length, 4, 'a damaged row does not break the list');
    const { byModel, cost } = await (await call('/api/consumption?days=1')).json();
    assert.deepEqual([byModel['claude:haiku'].jobs, byModel['claude:haiku'].input, byModel['claude:opus'].jobs], [1, 100, 1]);
    assert.deepEqual([byModel['claude:sonnet'].input, byModel['claude:opus'].input], [1000, 2000]);
    assert.ok(Math.abs(cost.totalUsd - Object.values(byModel).reduce((n, m) => n + (m.costUsd ?? 0), 0)) < 1e-9);

    assert.equal((await call('/api/ask', { method: 'POST', body: 'x'.repeat(2.5 * 1024 * 1024) })).status, 413);
    assert.equal((await call('/api/ask', { method: 'POST', body: '{' })).status, 400);
    assert.equal((await call('/api/cross-verify', { method: 'POST', body: JSON.stringify({ claim: 'x', cwd: 'proj', files: ['a'] }) })).status, 400);
    assert.equal((await call('/api/settings', { method: 'PUT', body: '{"maxConcurrency":true}' })).status, 400);
    assert.equal((await call('/api/settings', { method: 'PUT', body: '{"claudeAuth":"x"}' })).status, 400);
    const head = await call('/', { method: 'HEAD' });
    assert.deepEqual([head.status, await head.text()], [200, '']);
    assert.ok(Number(head.headers.get('content-length')) > 0);
    for (const limit of ['1.5', 'abc', '-3']) assert.equal((await call(`/api/jobs?limit=${limit}`)).status, 200, limit);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    assert.equal((await call('/api/images/img/import', { method: 'POST', body: 'not an image' })).status, 400);
    const imported = (await (await call('/api/images/img/import', { method: 'POST', body: png })).json()).job;
    assert.equal(imported.status, 'completed');
    assert.deepEqual(Buffer.from(await (await call('/api/images/img/file')).arrayBuffer()), png);
    assert.equal((await call('/api/images/img/import', { method: 'POST', body: png })).status, 409);

    const events = await call('/api/events');
    const reader = events.body.getReader();
    assert.equal((await call('/api/jobs/img?force=true', { method: 'DELETE' })).status, 200);
    assert.equal(fs.existsSync(imported.output_image_path), false);
    let seen = '';
    while (!seen.includes('event: job_deleted')) seen += Buffer.from((await reader.read()).value).toString();
    await reader.cancel();

    client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_JS], env: { ...env, BRIDGE_CALLER: 'claude' } }));
    const got = await client.callTool({ name: 'get_result', arguments: { job_id: 'bad' } });
    assert.equal(got.isError, true, 'a cancelled request is not a success');
    assert.equal(JSON.parse(got.content[0].text).status, 'cancelled');

    await stop(proc);
    proc = await start();
    assert.equal(await withCookie(cookie), 401, 'an old session ends with the server');
  } finally {
    await client?.close();
    await stop(proc);
  }
});

test('MCP client: deleted, finished late and aborted requests are reported as they are', async (t) => {
  const root = tempDir(t, 'mcp');
  fs.writeFileSync(path.join(root, 'auth-token'), 'x'.repeat(32));
  const cancelled = [];
  let reads = 0;
  let lateAt = Infinity;
  const job = (id, status) => ({ id, caller: 'claude', target: 'antigravity', source: 'mcp', type: 'ask', model: 'm', status, verdict: null, structured_output: null, response_text: 'r', error: null, duration_ms: 1, hashes_ok: null });
  const fake = http.createServer((req, res) => {
    const [, , , id, action] = req.url.split('/');
    if (action === 'cancel') cancelled.push(id);
    const gone = id === 'gone' && reads++ > 0;
    const status = id === 'late' && Date.now() > lateAt ? 'completed' : 'running';
    res.writeHead(gone ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(gone ? { error: 'Job not found' } : { job: job(id, status) }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const client = new Client({ name: 'test', version: '1' });
  t.after(async () => { await client.close(); fake.close(); fake.closeAllConnections(); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_JS], env: { ...process.env, BRIDGE_CALLER: 'claude', BRIDGE_DEPTH: '0', ORCH_DATA_DIR: root, ORCH_PORT: String(fake.address().port), MCP_WAIT_WINDOW_MS: '1400' } }));
  const get = (job_id, options) => client.callTool({ name: 'get_result', arguments: { job_id } }, undefined, options);

  lateAt = Date.now() + 1200;
  const [late, gone] = await Promise.all([get('late'), get('gone')]);
  assert.deepEqual([late.isError, JSON.parse(late.content[0].text).note], [false, undefined], 'finished during the last wait');
  assert.equal(gone.isError, true);
  assert.match(gone.content[0].text, /deleted/);

  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 200);
  await assert.rejects(get('active', { signal: ctrl.signal }));
  for (let i = 0; i < 30 && cancelled.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(cancelled, ['active'], 'cancelled exactly once');
});

test('queue: agy runs only after its guard is confirmed; waiting for it can be cancelled', async (t) => {
  const dir = tempDir(t, 'guard', () => store.close());
  const store = new JobStore(path.join(dir, 'db.sqlite'));
  const calls = [];
  const run = async (i) => { calls.push(i); return { ok: true, status: 'completed', prompt: 'p', responseText: 'r', verdict: { verdict: 'PASS', summary: 's', issues: [] }, deniedActions: null, usage: null, contextInfo: null, rateLimits: null, hashesOk: null, error: null, durationMs: 1 }; };
  const queue = new OrchestratorQueue(store, 1, { fetchAgyUsage: async () => null, runGenerateImage: run, runAskAgent: run, runCrossVerify: run });
  let checks = 0;
  queue.confirmGuard = async () => { checks++; return 'GUARD_BROKEN: test'; };
  const ask = (target) => queue.enqueueAsk({ caller: 'user', source: 'ui', target, prompt: 'x' });

  for (const job of [ask('antigravity'), queue.enqueueGenerateImage({ caller: 'user', source: 'ui', prompt: 'x' })]) {
    const r = await job.done;
    assert.deepEqual([r.status, r.error], ['error', 'GUARD_BROKEN: test']);
  }
  assert.deepEqual([calls.length, checks], [0, 2]);
  assert.equal((await ask('claude').done).status, 'completed');
  assert.equal(checks, 2, 'Claude does not need it');

  queue.confirmGuard = () => new Promise(() => {});
  const waiting = ask('antigravity');
  await new Promise((r) => setTimeout(r, 20));
  queue.cancel(waiting.job.id);
  assert.equal((await waiting.done).status, 'cancelled');

  // The original request is stored, passed on, and part of what makes two checks the same.
  queue.confirmGuard = async () => null;
  fs.writeFileSync(path.join(dir, 'a.js'), 'a');
  const req = { caller: 'claude', source: 'mcp', target: 'antigravity', claim: 'Suma este corectă.', cwd: dir, files: ['a.js'], originalRequest: 'Adună numerele.' };
  const first = await queue.enqueueCrossVerify(req).done;
  assert.deepEqual([first.original_request, calls.at(-1).originalRequest], ['Adună numerele.', 'Adună numerele.']);
  assert.equal(queue.enqueueCrossVerify(req).reused, true);
  const other = queue.enqueueCrossVerify({ ...req, originalRequest: 'Scade numerele.' });
  assert.ok(!other.reused);
  await other.done;
});
