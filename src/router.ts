import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentName } from './db.js';
import { resolveInputFile } from './files.js';

/**
 * Picks model and reasoning effort locally, without an AI call: a classifier request would cost about
 * as many tokens as a small verification. Callers over MCP may pass their own difficulty estimate.
 */
export const AUTO_MODEL = 'auto';
export type Difficulty = 'simple' | 'normal' | 'hard';
export const DIFFICULTIES: readonly Difficulty[] = ['simple', 'normal', 'hard'];

export interface Route {
  model: string;
  /** Passed as --effort to Claude; for Gemini it is already part of the model name. */
  effort: string;
}

export interface RouteAttempt extends Route {
  /** What this attempt alone consumed, so each model gets its own share of the cost. */
  usage?: unknown;
  verdict: string | null;
  status: string;
  tokens: number;
}

export interface Routing {
  auto: true;
  difficulty: Difficulty;
  reasons: string[];
  effort: string;
  attempts: RouteAttempt[];
}

export const ROUTES: Record<AgentName, Record<Difficulty, Route>> = {
  claude: {
    simple: { model: 'sonnet', effort: 'low' },
    normal: { model: 'sonnet', effort: 'medium' },
    hard: { model: 'opus', effort: 'high' },
  },
  antigravity: {
    simple: { model: 'gemini-4-neon-low', effort: 'low' },
    normal: { model: 'gemini-4-neon-medium', effort: 'medium' },
    hard: { model: 'gemini-4-neon-high', effort: 'high' },
  },
};

const RISK_TOPICS: Array<[RegExp, string]> = [
  [/\b(securit|vulnerab|exploit|injection|injecti|xss|csrf|sandbox|izolar|isolation|escap)/, 'security'],
  [/\b(autentific|authenti|autoriz|authoriz|oauth|jwt|permis|parol|password|credential)/, 'authentication'],
  [/\b(cript|crypt|encrypt|semnatur|signature)/, 'cryptography'],
  [/\b(race|concuren|concurren|deadlock|mutex|thread|paralel|parallel|atomic|sincroniz|synchroniz)/, 'concurrency'],
  [/\b(tranzact|transact|migra|rollback|coruper|corrupt|pierd\w* (de )?date|data loss)/, 'data integrity'],
  [/\b(plat[aiei]\b|plati|payment|billing|factur|achizit|purchase|iap)/, 'payments'],
  [/\b(memory leak|scurger\w* de memorie|use.after.free|overflow)/, 'memory'],
];
const DEEP_TASK = /\b(analiz|analys|analyz|arhitect|architect|proiecte|design a|demonstr|prove|proof|debug|cauza|root cause|optimiz|refactor|complexit|algoritm|algorithm|strateg|compromis|trade.?off)/;
const UNIVERSAL_CLAIM = /\b(toate cazurile|orice|niciodata|mereu|intotdeauna|always|never|every|any input|all cases)\b/;

const WHOLE = '(tot|toata|toate|intreg\\w*|complet\\w*|integral\\w*|whole|entire|full|all)';
const PROJECT = '(joc\\w*|proiect\\w*|cod|codul\\w*|aplicati\\w*|site\\w*|repo\\w*|fisier\\w*|sistem\\w*|game|project|code|codebase|app|files|system)';
/** Short requests that cover a lot: "fa-mi un audit la tot jocul". */
const BROAD_SCOPE = new RegExp(`\\b(audit\\w*|aduit\\w*|de la zero|cap la coada|from scratch|end.to.end)\\b|\\b${WHOLE}\\b.{0,25}\\b${PROJECT}\\b|\\b${PROJECT}\\s+${WHOLE}\\b`);
/** Only these are cheap for sure: a short factual question or a small text transformation. */
const QUICK_QUESTION = /^(ce|care|cine|cand|unde|cat|cata|cati|cate|cum se (scrie|spune|numeste|cheama|traduce)|este|exista|what|which|who|when|where|is|are|does|how (many|much))\b/;
const QUICK_TRANSFORM = /^(tradu|traduce|corecteaza|reformuleaza|translate|rephrase)\b/;
const LOCAL_MATERIAL = /\b(jocul|jocului|proiectul|proiectului|codul|codului|aplicatia|aplicatiei|site-ul|repo|repo-ul|fisierul|fisierele|folderul|my (game|project|code|app|site)|the (codebase|repo)|this (project|code|file))\b|\b[a-z]:[\\/]|\b[\w-]+\.(js|ts|tsx|jsx|py|json|html|css|java|kt|md)\b/;

const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function estimateMaterial(cwd: string, files: string[] | undefined, diff: string | undefined): { tokens: number; files: number } {
  let bytes = diff ? Buffer.byteLength(diff, 'utf8') : 0;
  const seen = new Set<string>(); // one file may be written in several ways: a.js, A.js, ./a.js
  for (const f of files ?? []) {
    try {
      const file = resolveInputFile(cwd, f);
      if (!file.ok || seen.has(file.real)) continue;
      seen.add(file.real);
      bytes += fs.statSync(file.real).size;
    } catch {
      // a missing file is reported by the runner
    }
  }
  return { tokens: Math.ceil(bytes / 4), files: seen.size };
}

/** A plain question carries no files, so a request about the user's own project cannot be answered from it. */
export function asksAboutUnsentFiles(text: string): boolean {
  return text.length < 1500 && !text.includes('```') && LOCAL_MATERIAL.test(plain(text));
}

/** Null when a file is refused or cannot be read: the runner then reports the real problem. */
export function contentKey(target: AgentName, model: string, claim: string, cwd: string, files: string[] | undefined, diff: string | undefined, originalRequest?: string): string | null {
  const hash = crypto.createHash('sha256').update(JSON.stringify(['v4', target, model, claim.trim(), path.resolve(cwd), diff ?? '', originalRequest?.trim() ?? '']));
  try {
    const found = new Map<string, string>();
    for (const f of files ?? []) {
      const file = resolveInputFile(cwd, f);
      if (!file.ok) return null;
      found.set(file.real, crypto.createHash('sha256').update(fs.readFileSync(file.real)).digest('hex'));
    }
    hash.update(JSON.stringify([...found].sort(([a], [b]) => (a < b ? -1 : 1))));
  } catch {
    return null;
  }
  return hash.digest('hex');
}

export function assessDifficulty(input: {
  kind: 'cross_verify' | 'ask';
  text: string;
  material?: { tokens: number; files: number };
  hint?: Difficulty;
}): { difficulty: Difficulty; reasons: string[] } {
  const text = plain(input.text).trim();
  const reasons: string[] = [];
  let score = 0;

  const topics = RISK_TOPICS.filter(([re]) => re.test(text)).map(([, name]) => name);
  if (topics.length > 0) {
    score += topics.length > 1 ? 4 : 2;
    reasons.push(`sensitive topic: ${topics.join(', ')}`);
  }

  const broad = BROAD_SCOPE.test(text);
  if (broad) {
    score += 4;
    reasons.push('covers a whole project');
  }

  const { tokens = 0, files = 0 } = input.material ?? {};
  if (input.hint) {
    const tooMuch = tokens > 2000 || files > 3;
    const difficulty = input.hint === 'simple' && (topics.length > 0 || broad || tooMuch) ? 'normal' : input.hint;
    if (input.hint === 'simple' && tooMuch) reasons.push(`~${tokens.toLocaleString('en-GB')} tokens of material in ${files} ${files === 1 ? 'file' : 'files'}`);
    return { difficulty, reasons: ['estimated by the agent that sent it', ...reasons] };
  }

  if (DEEP_TASK.test(text)) {
    score += 2;
    reasons.push('needs analysis');
  }
  if (input.kind === 'cross_verify' && UNIVERSAL_CLAIM.test(text)) {
    score += 1;
    reasons.push('claim about all cases');
  }
  if (text.length > 600) {
    score += text.length > 4000 ? 2 : 1;
    reasons.push('long text');
  }
  if (tokens > 2000) {
    score += tokens > 25000 ? 4 : tokens > 8000 ? 2 : 1;
    reasons.push(`~${tokens.toLocaleString('en-GB')} tokens of material`);
  }
  if (files > 3) {
    score += files > 8 ? 2 : 1;
    reasons.push(`${files} files`);
  }

  // A short request is not necessarily an easy one: without a clear sign that it is, start at medium.
  if (input.kind === 'ask' && score < 2) {
    const quick = text.length <= 200 && (QUICK_QUESTION.test(text) || QUICK_TRANSFORM.test(text));
    if (!quick) {
      score = 2;
      reasons.push('open request');
    }
  }

  if (reasons.length === 0) reasons.push(input.kind === 'ask' ? 'short, direct question' : 'simple topic, little material');
  return { difficulty: score >= 4 ? 'hard' : score >= 2 ? 'normal' : 'simple', reasons };
}

/** With little quota left, Claude stays on Sonnet, which uses less of the limit than Opus. */
export function pickRoute(target: AgentName, difficulty: Difficulty, quotaTight: boolean): Route {
  if (target === 'claude' && difficulty === 'hard' && quotaTight) return { model: 'sonnet', effort: 'high' };
  return ROUTES[target][difficulty];
}

export function isQuotaTight(limits: unknown, now = Date.now()): boolean {
  const l = limits as Record<string, { utilizationPct?: number | null; resetsAt?: string | null } | null> | undefined;
  return ['fiveHour', 'weekly'].some((k) => {
    const w = l?.[k];
    if (!w || typeof w.utilizationPct !== 'number') return false;
    if (w.resetsAt && new Date(w.resetsAt).getTime() <= now) return false;
    return w.utilizationPct >= 80;
  });
}

export const MISSING_MATERIAL = 'MISSING MATERIAL';

/** One retry, one level up, only when a stronger model could settle it: not when files are missing or quota is low. */
export function nextDifficulty(
  current: Difficulty,
  result: { status: string; verdict: string | null; summary: string | null; invalidOutput: boolean },
  quotaTight: boolean
): Difficulty | null {
  if (current === 'hard' || quotaTight) return null;
  const undecided = result.status === 'completed' && result.verdict === 'INCONCLUSIVE' && !(result.summary ?? '').toUpperCase().includes(MISSING_MATERIAL);
  if (!undecided && !result.invalidOutput) return null;
  return current === 'simple' ? 'normal' : 'hard';
}

/** Sums the counters, so an escalated request reports everything it consumed. */
export function addUsage(a: unknown, b: unknown): unknown {
  if (!a) return b;
  if (!b) return a;
  const out: Record<string, unknown> = { ...(b as Record<string, unknown>) };
  for (const [k, v] of Object.entries(a as Record<string, unknown>)) {
    if (typeof v === 'number') out[k] = v + (typeof out[k] === 'number' ? (out[k] as number) : 0);
    else if (k === 'cache_creation') out[k] = addUsage(v, out[k]); // its parts have different prices
  }
  return out;
}
