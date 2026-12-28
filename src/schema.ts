import path from 'node:path';

export type Verdict = 'PASS' | 'ISSUES' | 'INCONCLUSIVE';
export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface VerdictIssue {
  severity: Severity;
  file: string;
  line: number;
  description: string;
  evidence: string;
}

export interface VerdictResult {
  verdict: Verdict;
  summary: string;
  issues: VerdictIssue[];
}

export const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'issues'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'ISSUES', 'INCONCLUSIVE'] },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'file', 'line', 'description', 'evidence'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          file: { type: 'string' },
          line: { type: 'integer' },
          description: { type: 'string' },
          evidence: { type: 'string' },
        },
      },
    },
  },
} as const;

const VALID_VERDICTS = new Set<string>(['PASS', 'ISSUES', 'INCONCLUSIVE']);
const VALID_SEVERITIES = new Set<string>(['critical', 'high', 'medium', 'low']);

export function validateVerdict(data: unknown): { ok: true; value: VerdictResult } | { ok: false; error: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'structured_output is not an object' };
  }
  const obj = data as Record<string, unknown>;
  if (typeof obj.verdict !== 'string' || !VALID_VERDICTS.has(obj.verdict)) {
    return { ok: false, error: `Invalid verdict: ${String(obj.verdict)}` };
  }
  if (typeof obj.summary !== 'string') {
    return { ok: false, error: 'Missing or invalid summary string' };
  }
  if (!Array.isArray(obj.issues)) {
    return { ok: false, error: 'Missing or invalid issues array' };
  }

  const issues: VerdictIssue[] = [];
  for (let i = 0; i < obj.issues.length; i++) {
    const item = obj.issues[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `issues[${i}] is not an object` };
    }
    const it = item as Record<string, unknown>;
    if (typeof it.severity !== 'string' || !VALID_SEVERITIES.has(it.severity)) {
      return { ok: false, error: `issues[${i}].severity invalid: ${String(it.severity)}` };
    }
    if (typeof it.file !== 'string') {
      return { ok: false, error: `issues[${i}].file must be a string` };
    }
    if (typeof it.line !== 'number' || !Number.isInteger(it.line)) {
      return { ok: false, error: `issues[${i}].line must be an integer` };
    }
    if (typeof it.description !== 'string') {
      return { ok: false, error: `issues[${i}].description must be a string` };
    }
    if (typeof it.evidence !== 'string') {
      return { ok: false, error: `issues[${i}].evidence must be a string` };
    }
    issues.push({
      severity: it.severity as Severity,
      file: it.file,
      line: it.line,
      description: it.description,
      evidence: it.evidence,
    });
  }

  return {
    ok: true,
    value: {
      verdict: obj.verdict as Verdict,
      summary: obj.summary,
      issues,
    },
  };
}

const SENSITIVE_PATTERNS: RegExp[] = [
  /(^|[\\/])\.env(rc)?(\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /(^|[\\/])keystore\.properties$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])service-account[^\\/]*\.json$/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
  /(^|[\\/])\.?credentials(\.|$)/i,
  /(^|[\\/])\.git-credentials$/i,
  /(^|[\\/])[._]netrc$/i,
  /(^|[\\/])\.pypirc$/i,
  /(^|[\\/])\.claude\.json$/i,
  /(^|[\\/])mcp_config\.json$/i,
  /(^|[\\/])(oauth_creds|client_secret[^\\/]*)\.json$/i,
  /(^|[\\/])\.(docker[\\/]config\.json|kube[\\/]config)$/i,
  /\.(ppk|kdbx|ovpn|p8)$/i,
  /(^|[\\/])\.(gitconfig|htpasswd)$/i,
  /\.tfstate(\.|$)/i,
  /(^|[\\/])orchestrator\.sqlite/i,
  /(^|[\\/])\.aws[\\/]/i,
  /(^|[\\/])\.ssh[\\/]/i,
  /auth-token$/i,
  /secrets?\.(json|ya?ml|toml|txt|env)$/i,
];

export function isSensitiveFilePath(filePath: string): boolean {
  const cleaned = filePath.trim().replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');
  if (!cleaned || cleaned === '/dev/null') return false;
  const normalized = path.normalize(cleaned);
  return SENSITIVE_PATTERNS.some((re) => re.test(normalized) || re.test(cleaned));
}

export function extractDiffPaths(diffText: string): string[] {
  const paths: string[] = [];
  const lines = diffText.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git\s+(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))/);
      if (m) {
        paths.push(m[1] || m[2], m[3] || m[4]);
      }
      // Git does not quote names with spaces, so every " b/" may be the border between the two names.
      const rest = line.slice('diff --git '.length);
      for (let i = rest.indexOf(' b/'); i !== -1; i = rest.indexOf(' b/', i + 1)) paths.push(rest.slice(0, i), rest.slice(i + 1));
      continue;
    }
    const binary = line.match(/^Binary files (.+) and (.+) differ$/);
    if (binary) {
      paths.push(binary[1], binary[2]);
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const raw = line.slice(4).trim().split('\t')[0].trim();
      if (raw && raw !== '/dev/null') paths.push(raw);
      continue;
    }
    if (line.startsWith('rename from ') || line.startsWith('rename to ') || line.startsWith('copy from ') || line.startsWith('copy to ')) {
      const raw = line.replace(/^(rename|copy)\s+(from|to)\s+/, '').trim();
      if (raw) paths.push(raw);
    }
  }
  return paths;
}

export function findSensitivePathInDiff(diffText: string): string | null {
  for (const p of extractDiffPaths(diffText)) {
    if (isSensitiveFilePath(p)) return p;
  }
  return null;
}
