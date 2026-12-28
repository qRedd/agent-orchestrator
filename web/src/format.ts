/** Day before month and a 24-hour clock. */
export const LOCALE = 'en-GB';

/** "gemini-4-neon-high" -> "Gemini 4 Neon High", "sonnet" -> "Claude Sonnet". Unknown names are shown as they are. */
export function modelLabel(id: string): string {
  if (id === 'auto') return 'Automatic (recommended)';
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  if (/^(sonnet|opus|haiku|fable)$/.test(id)) return `Claude ${cap(id)}`;
  const m = id.match(/^gemini-(?:(\d+(?:\.\d+)?)-)?([a-z]+)-(low|medium|high|xhigh)$/);
  return m ? `Gemini ${m[1] ? `${m[1]} ` : ''}${cap(m[2])} ${m[3] === 'xhigh' ? 'XHigh' : cap(m[3])}` : id;
}

/** 0.0074 -> "$0.0074". Small amounts keep two significant digits. */
export function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.0001) return '< $0.0001';
  const digits = usd >= 1 || usd === 0 ? 2 : usd >= 0.1 ? 3 : 4;
  return `$${usd.toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
}

export function effortLabel(effort: string): string {
  return `${effort === 'xhigh' ? 'very high' : effort} effort`;
}

export function difficultyLabel(d: 'simple' | 'normal' | 'hard'): string {
  return { simple: 'Simple', normal: 'Medium', hard: 'Hard' }[d];
}

export type Theme = 'dark' | 'light';
const THEME_KEY = 'orch-theme';

export function readTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  // Same color as --side; the desktop app paints its title bar with it.
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#F4F5F6' : '#000000');
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // the choice simply is not remembered
  }
}

export function agentLabel(a: string): string {
  if (a === 'claude') return 'Claude';
  if (a === 'antigravity') return 'Antigravity';
  return 'You';
}

export function formatNum(n: number, decimals = 0): string {
  return n.toLocaleString(LOCALE, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '–';
  if (ms < 1000) return `${ms} ms`;
  const sec = ms / 1000;
  return sec < 60 ? `${formatNum(sec, 1)} s` : `${Math.floor(sec / 60)} min ${Math.floor(sec % 60)} s`;
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '–';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${formatNum(bytes / 1024, 1)} KB`;
  return `${formatNum(bytes / (1024 * 1024), 2)} MB`;
}

/** "1 image", "5 images". */
export function plural(n: number, one: string, many: string): string {
  return `${formatNum(n)} ${n === 1 ? one : many}`;
}

/** For searching: "cafe" also finds "Café". */
export const searchable = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
