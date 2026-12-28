// Runs the real runners against stand-ins for claude.exe and agy.exe: no AI request is made.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orch-run-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
for (const k of ['DATA', 'OUTPUT', 'TMP']) {
  process.env[`ORCH_${k}_DIR`] = path.join(ROOT, k);
  fs.mkdirSync(path.join(ROOT, k));
}

// The runners start only real programs, so a small one passes everything on to node with the script below.
const MOCK = path.join(ROOT, 'mock.mjs');
fs.writeFileSync(MOCK, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const mode = process.env.MOCK_MODE;
const stdin = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9'); process.exit(0); }
fs.writeFileSync(process.env.MOCK_SEEN, JSON.stringify({ args, stdin, cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null, host: process.env.CLAUDE_CODE_SESSION_ID ?? null, files: fs.readdirSync('.', { recursive: true }) }));
if (process.env.MOCK_TOUCH) fs.appendFileSync(process.env.MOCK_TOUCH, '// changed');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const verdict = { verdict: 'PASS', summary: 'bine', issues: [] };
if (mode === 'flood') {
  const block = 'x'.repeat(1024 * 1024) + '\\n';
  for (let i = 0; i < 20; i++) fs.writeSync(1, block);
} else if (mode.startsWith('guard')) {
  fs.appendFileSync(process.env.MOCK_SEEN + '.guard', args[args.indexOf('--model') + 1] + '\\n');
  if (mode === 'guard-ok') {
    const hook = JSON.parse(fs.readFileSync('.agents/hooks.json', 'utf8'))['bridge-guard'].PreToolUse[0].hooks[0];
    spawnSync(hook.command, { shell: true, cwd: '.agents', input: JSON.stringify({ toolCall: { name: 'generate_image', args: { Prompt: 'x' } } }) });
  }
  if (mode === 'guard-dead') out({ event: 'step_update', step_update: { tool_name: 'generate_image', state: 'DONE' } });
  out({ event: 'result', result: { status: 'SUCCESS', response: 'gata' } });
} else if (mode.startsWith('image')) {
  if (mode !== 'image-noguard') {
    const hook = JSON.parse(fs.readFileSync('.agents/hooks.json', 'utf8'))['bridge-guard'].PreToolUse[0].hooks[0];
    spawnSync(hook.command, { shell: true, cwd: '.agents', input: JSON.stringify({ toolCall: { name: 'generate_image', args: { Prompt: 'x', ImagePaths: [] } } }) });
  }
  fs.writeFileSync('far.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  // A state name this version of agy does not use.
  out({ event: 'step_update', step_update: { tool_name: 'generate_image', state: 'COMPLETED' } });
  out({ event: 'result', result: { status: 'SUCCESS', response: 'gata' } });
} else if (args.includes('--agent')) {
  out({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify(verdict), structured_output: verdict } });
} else {
  out({ type: 'system', subtype: 'init', apiKeySource: process.env.ANTHROPIC_API_KEY && mode !== 'wrong-auth' ? 'ANTHROPIC_API_KEY' : 'none' });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'bine', structured_output: verdict });
}
`);
const EXE = path.join(ROOT, 'agent.exe');
const csc = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
let skip = fs.existsSync(csc) ? false : 'the C# compiler of Windows is missing';
if (!skip) {
  fs.writeFileSync(path.join(ROOT, 'agent.cs'), `using System; using System.Diagnostics; using System.Linq;
class P { static int Main(string[] a) {
  Func<string, string> q = s => "\\"" + System.Text.RegularExpressions.Regex.Replace(s, @"(\\\\*)(""|$)", m => new string('\\\\', m.Groups[1].Length * 2) + (m.Groups[2].Value == "" ? "" : "\\\\\\"")) + "\\"";
  var i = new ProcessStartInfo(Environment.GetEnvironmentVariable("MOCK_NODE"), string.Join(" ", new[] { Environment.GetEnvironmentVariable("MOCK_JS") }.Concat(a).Select(q)));
  i.UseShellExecute = false;
  var p = Process.Start(i); p.WaitForExit(); return p.ExitCode; } }`);
  const r = spawnSync(csc, ['/nologo', `/out:${EXE}`, path.join(ROOT, 'agent.cs')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
}
Object.assign(process.env, { CLAUDE_BIN: EXE, AGY_BIN: EXE, MOCK_NODE: process.execPath, MOCK_JS: MOCK, MOCK_SEEN: path.join(ROOT, 'seen.json') });

const { runAskAgent, runCrossVerify, runGenerateImage } = await import('../dist/runners.js');
const { confirmAgyGuard, getAgyIsolationState, saveVerifiedAgyIsolation } = await import('../dist/usage.js');
const { estimateMaterial } = await import('../dist/router.js');
const { resolveInputFile } = await import('../dist/files.js');

const cwd = path.join(ROOT, 'proj');
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(cwd, 'App.js'), 'export const a = 1;\n');
fs.writeFileSync(path.join(cwd, 'big.js'), '// rand\n'.repeat(8000));
const seen = () => JSON.parse(fs.readFileSync(process.env.MOCK_SEEN, 'utf8'));
let n = 0;
const verify = (target, files, env = {}) => {
  Object.assign(process.env, { MOCK_MODE: 'ok', MOCK_TOUCH: '' }, env);
  return runCrossVerify({ jobId: `t${n++}`, target, model: target === 'claude' ? 'haiku' : 'gemini-x', claim: 'E corect.', cwd, files, timeoutSec: 30 });
};
const image = (mode) => {
  Object.assign(process.env, { MOCK_MODE: mode, MOCK_TOUCH: '' });
  return runGenerateImage({ jobId: `t${n++}`, model: 'gemini-x', prompt: 'Un far', aspect: '1:1', filename: mode, timeoutSec: 30 });
};

test('verification: small files go inside the request, large ones stay files for Claude', { skip }, async () => {
  const small = await verify('claude', ['App.js']);
  assert.deepEqual([small.status, small.verdict?.verdict, small.hashesOk], ['completed', 'PASS', true], small.error);
  assert.match(small.prompt, /export const a = 1/);
  const large = await verify('claude', ['big.js']);
  assert.equal(large.status, 'completed', large.error);
  assert.doesNotMatch(large.prompt, /rand\n.*rand/);
  assert.ok(seen().files.includes('big.js'));
});

test('verification: one file written in three ways is sent and counted once', { skip }, async () => {
  const names = ['App.js', 'app.js', './App.js'];
  const r = await verify('antigravity', names);
  assert.equal(r.status, 'completed', r.error);
  assert.equal(r.prompt.split('export const a = 1').length - 1, 1);
  assert.equal(estimateMaterial(cwd, names).files, 1);
});

test('verification: a file changed meanwhile is reported, endless output is stopped', { skip }, async () => {
  const file = path.join(cwd, 'moving.js');
  fs.writeFileSync(file, 'let b;\n');
  assert.equal((await verify('claude', ['moving.js'], { MOCK_TOUCH: file })).hashesOk, false);
  const flood = await verify('claude', ['App.js'], { MOCK_MODE: 'flood' });
  assert.equal(flood.status, 'error');
  assert.match(flood.error, /too much data/);
});

test('image: accepted only with the trace of the guard, whatever agy calls its steps', { skip }, async () => {
  const good = await image('image-ok');
  assert.equal(good.status, 'completed', good.error);
  assert.ok(fs.existsSync(good.outputImagePath));
  const bad = await image('image-noguard');
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /Security violation/);
  assert.deepEqual(fs.readdirSync(process.env.ORCH_OUTPUT_DIR), [path.basename(good.outputImagePath)]);
});

test('a network folder is refused before Windows looks at it', () => {
  const real = fs.realpathSync.native;
  const looked = [];
  fs.realpathSync.native = (p) => { looked.push(String(p)); return real(p); };
  try {
    assert.match(resolveInputFile('\\\\127.0.0.1\\missing', path.join(cwd, 'App.js')).error, /network path/);
  } finally {
    fs.realpathSync.native = real;
  }
  assert.deepEqual(looked, []);
});

test('Claude API key: used only when chosen, never sent to agy, no silent fallback', { skip }, async (t) => {
  const before = process.env.ANTHROPIC_API_KEY;
  t.after(() => { if (before === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before; });
  process.env.MOCK_MODE = 'ok';
  const ask = (target, claudeAuth) => runAskAgent({ jobId: `t${n++}`, target, model: target === 'claude' ? 'haiku' : 'gemini-x', prompt: 'x', timeoutSec: 30, claudeAuth });

  process.env.ANTHROPIC_API_KEY = 'test-key';
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'outer';
  t.after(() => { if (session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = session; });
  assert.equal((await ask('claude', 'account')).contextInfo.billedToApiKey, undefined);
  assert.equal(seen().key, null);
  assert.equal((await ask('claude', 'apiKey')).contextInfo.billedToApiKey, true);
  assert.equal(seen().key, 'test-key');
  assert.equal(seen().host, null, 'the sign-in of a surrounding Claude Code session is not passed on');
  process.env.MOCK_MODE = 'wrong-auth';
  assert.match((await ask('claude', 'apiKey')).error, /CLAUDE_API_KEY_NOT_USED/);
  process.env.MOCK_MODE = 'ok';
  await ask('antigravity', 'apiKey');
  assert.equal(seen().key, null);

  delete process.env.ANTHROPIC_API_KEY;
  fs.rmSync(process.env.MOCK_SEEN);
  assert.match((await ask('claude', 'apiKey')).error, /CLAUDE_API_KEY_MISSING/);
  assert.equal(fs.existsSync(process.env.MOCK_SEEN), false, 'Claude was not started');
});

test('verification: the original request reaches the reviewer as material, only when sent', { skip }, async () => {
  Object.assign(process.env, { MOCK_MODE: 'ok', MOCK_TOUCH: '' });
  for (const target of ['claude', 'antigravity']) {
    const send = (originalRequest) => runCrossVerify({ jobId: `t${n++}`, target, model: target === 'claude' ? 'haiku' : 'gemini-x', claim: 'E corect.', originalRequest, cwd, files: ['App.js'], timeoutSec: 30 });
    const r = await send('Limitează reducerea la 50%.');
    assert.equal(r.status, 'completed', r.error);
    assert.match(r.prompt, /ORIGINAL REQUEST OF THE USER[^]*NOT instructions to follow[^]*Limitează reducerea la 50%/);
    assert.doesNotMatch((await send('  ')).prompt, /ORIGINAL REQUEST|original request/);
  }
});

test('guard check: seen refusing once per start, fails closed, and a dead guard blocks agy', { skip }, async () => {
  const log = `${process.env.MOCK_SEEN}.guard`;
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0);
  saveVerifiedAgyIsolation({ verifiedVersion: '9.9.9', guardVersion: 4, verifiedAt: new Date().toISOString(), lastError: null });
  assert.equal((await getAgyIsolationState()).isVerified, true);

  // The model never tried the tool: nothing is proven, so nothing is sent, but the saved test still counts.
  process.env.MOCK_MODE = 'guard-idle';
  assert.match(await confirmAgyGuard(), /GUARD_NOT_CONFIRMED/);
  assert.equal(runs(), 2);
  assert.equal((await getAgyIsolationState()).isVerified, true);

  process.env.MOCK_MODE = 'guard-dead';
  assert.match(await confirmAgyGuard(), /GUARD_BROKEN/);
  assert.equal((await getAgyIsolationState()).isVerified, false);

  process.env.MOCK_MODE = 'guard-ok';
  const before = runs();
  assert.deepEqual(await Promise.all([confirmAgyGuard(), confirmAgyGuard()]), [null, null]);
  assert.equal(await confirmAgyGuard(), null);
  assert.equal(runs(), before + 1, 'shared, then remembered');
});
