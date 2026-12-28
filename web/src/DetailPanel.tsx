import { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { AlertTriangle, Check, ChevronDown, Copy, RotateCcw, Trash2, X } from 'lucide-react';
import { GeminiWebFallback } from './GeminiWebFallback';
import { InlineText } from './InlineText';
import { agentLabel, difficultyLabel, effortLabel, formatBytes, formatCost, formatDuration, formatNum, modelLabel } from './format';
import { jobStatus } from './jobStatus';
import { useCopy } from './useCopy';
import { Elapsed } from './useNow';
import type { Job, Severity } from './types';

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

function extractTokenSummary(usage: Record<string, unknown> | null): string | null {
  if (!usage) return null;
  const cRead = typeof usage.cache_read_input_tokens === 'number'
    ? usage.cache_read_input_tokens
    : (typeof usage.cache_read_tokens === 'number' ? usage.cache_read_tokens : 0);
  // agy counts cached input inside input_tokens; Claude reports it separately.
  const agyCached = typeof usage.cache_read_tokens === 'number' ? usage.cache_read_tokens : 0;
  const inp = Math.max(0, (typeof usage.input_tokens === 'number' ? usage.input_tokens : 0) - agyCached);
  const cWrite = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0;
  const out = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
  const totalIn = inp + cRead + cWrite;
  if (totalIn === 0 && out === 0) return null;
  const cacheTotal = cRead + cWrite;
  if (cacheTotal > 0) {
    return `${formatNum(totalIn)} input (${formatNum(inp)} new + ${formatNum(cacheTotal)} cache) · ${formatNum(out)} output`;
  }
  return `${formatNum(totalIn)} input · ${formatNum(out)} output`;
}

function CopyButton({ text }: { text: string }) {
  const [copied, copy] = useCopy();
  return (
    <button type="button" className="copy-btn" onClick={() => copy(text)} title="Copy the evidence" aria-label="Copy">
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

interface DetailPanelProps {
  job: Job;
  onClose: () => void;
  onCancel: (jobId: string) => void;
  onRerun: (job: Job) => void;
  /** Resolves to true when only a permanent delete is left. */
  onDelete: (jobId: string, force: boolean) => Promise<boolean>;
}

export function DetailPanel({ job, onClose, onCancel, onRerun, onDelete }: DetailPanelProps) {
  const isActive = job.status === 'pending' || job.status === 'running';
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [mustForce, setMustForce] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const remove = async () => {
    setDeleting(true);
    setMustForce(await onDelete(job.id, mustForce));
    setDeleting(false);
  };
  const [showAll, setShowAll] = useState(false);
  const { label, tone, Icon, spin } = jobStatus(job);
  const summary = job.structured_output?.summary || job.claim || job.prompt;
  /** The answer takes the place of the claim, so the claim is shown under it. */
  const claim = job.structured_output?.summary ? job.claim : null;
  const original = job.original_request;
  const longSummary = summary.length > 400 || (claim?.length ?? 0) > 400 || (original?.length ?? 0) > 400;

  const sortedIssues = useMemo(() => {
    const list = job.structured_output?.issues ?? [];
    return [...list].sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
  }, [job]);

  const tokenSummary = useMemo(() => extractTokenSummary(job.usage), [job.usage]);
  const ctx = job.context_info;

  return (
    <aside className="detail-pane" aria-label="Request details">
      <div className="detail-header">
        <button type="button" className="btn ghost sm" onClick={onClose} aria-label="Close the panel">
          <X size={16} />
          <span>Close</span>
        </button>
        <div className="actions">
          {isActive && (
            <button type="button" className="btn danger sm" onClick={() => onCancel(job.id)}>
              Cancel
            </button>
          )}
          <button type="button" className="btn sm" onClick={() => onRerun(job)}>
            <RotateCcw size={13} />
            <span>Run again</span>
          </button>
          {!isActive && (
            <button type="button" className="btn danger sm" onClick={() => setConfirmDelete((v) => !v)} aria-label="Delete the request" aria-expanded={confirmDelete}>
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      {confirmDelete && !isActive && (
        <div className="banner confirm-delete" role="alert">
          <span>
            {mustForce
              ? 'The image could not be moved to the Recycle Bin. Delete it permanently?'
              : job.type === 'image'
              ? 'Delete this request from the history and move the image to the Recycle Bin?'
              : 'Permanently delete this request from the history?'}
          </span>
          <div className="actions">
            <button type="button" className="btn danger sm" disabled={deleting} onClick={() => void remove()}>{mustForce ? 'Delete permanently' : 'Confirm'}</button>
            <button type="button" className="btn sm" disabled={deleting} onClick={() => { setConfirmDelete(false); setMustForce(false); }}>No</button>
          </div>
        </div>
      )}

      <div className="detail-body">
        <div className={`verdict-block ${tone}`}>
          <div className={`verdict-title ${tone}`}>
            <Icon size={20} className={spin ? 'spin' : undefined} />
            <span>{label}</span>
          </div>
          <p className={`verdict-summary ${longSummary && !showAll ? 'clamped' : ''}`}>
            <InlineText text={summary} />
          </p>
          {claim && (
            <p className={`verdict-summary ${claim.length > 400 && !showAll ? 'clamped' : ''}`}>
              <span className="muted">Claim: </span>
              <InlineText text={claim} />
            </p>
          )}
          {original && (
            <p className={`verdict-summary ${original.length > 400 && !showAll ? 'clamped' : ''}`}>
              <span className="muted">Original request: </span>
              <InlineText text={original} />
            </p>
          )}
          {longSummary && (
            <button type="button" className="link-btn" onClick={() => setShowAll((s) => !s)} aria-expanded={showAll}>
              {showAll ? 'Show less' : 'Show all'}
            </button>
          )}
          <div className="meta-inline">
            <span className="icon-line">
              <span className={`agent-dot ${job.caller}`} />
              <span className={`agent-name ${job.caller}`}>{agentLabel(job.caller)}</span>
              <span role="img" aria-label="to">→</span>
              <span className={`agent-dot ${job.target}`} />
              <span className={`agent-name ${job.target}`}>{agentLabel(job.target)}</span>
            </span>
            <span>{job.image_meta?.origin === 'gemini-web' ? 'Gemini web' : modelLabel(job.model)}</span>
            {job.routing && <span>{effortLabel(job.routing.effort)}</span>}
            <span>{isActive ? <Elapsed since={job.started_at || job.created_at} /> : formatDuration(job.duration_ms)}</span>
          </div>
          {job.files.length > 0 && (
            <div className="meta-inline">
              <span className="mono">{job.files.join(', ')}</span>
              {job.hashes_ok === true && <span className="tone-ok">Files unchanged</span>}
            </div>
          )}
        </div>

        {job.hashes_ok === false && (
          <div className="warn-box">
            <AlertTriangle size={16} />
            <span>The files changed during the check. {job.status === 'completed' ? 'The verdict is about the version at its start.' : ''}</span>
          </div>
        )}

        {job.type === 'image' && job.status === 'completed' && (
          <img className="detail-image" src={`/api/images/${encodeURIComponent(job.id)}/file`} alt={job.prompt} />
        )}

        {job.type === 'image' && (job.status === 'error' || job.status === 'timeout') && <GeminiWebFallback key={job.id} job={job} />}

        {job.error && (
          <div>
            <h3 className="section-label">Error</h3>
            <div className="error-box">{job.error}</div>
          </div>
        )}

        {job.type === 'cross_verify' && sortedIssues.length > 0 && (
          <div>
            <h3 className="section-label">Problems ({sortedIssues.length})</h3>
            <div>
              {sortedIssues.map((issue, idx) => (
                <div key={idx} className="issue-item">
                  <div className="issue-head">
                    <span className={`sev-label ${issue.severity}`}>{SEVERITY_LABEL[issue.severity] ?? issue.severity}</span>
                    <span className="issue-loc">{issue.file}:{issue.line}</span>
                  </div>
                  <p className="issue-desc">
                    <InlineText text={issue.description} />
                  </p>
                  <div className="code-block">
                    <CopyButton text={issue.evidence} />
                    <pre>{issue.evidence}</pre>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {job.type === 'cross_verify' && job.structured_output && sortedIssues.length === 0 && (
          <div className="muted">No problems reported.</div>
        )}

        {job.type === 'ask' && job.response_text && (
          <div>
            <h3 className="section-label">Answer</h3>
            <div className="markdown-body">
              <ReactMarkdown components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{job.response_text}</ReactMarkdown>
            </div>
          </div>
        )}

        {job.cost_usd !== null && (
          <div>
            <h3 className="section-label">Estimated cost</h3>
            <p className="context-tokens"><strong className="cost-value">{formatCost(job.cost_usd)}</strong> {ctx?.billedToApiKey ? 'billed to your API key.' : 'at API prices. If Claude Code or Antigravity uses a subscription, you do not pay it separately.'}</p>
          </div>
        )}

        {/* Context Bar */}
        {ctx && (
          <div className="context-section">
            <h3 className="section-label">Context and tokens</h3>
            {tokenSummary && <p className="context-tokens">{tokenSummary}</p>}
            {ctx.contextWindow && ctx.usedContextTokens !== null ? (
              <>
                <div className="context-headline">
                  <span>
                    Context used: <strong>{formatNum(ctx.usedContextTokens)}</strong> of{' '}
                    <strong>{formatNum(ctx.contextWindow)}</strong>
                  </span>
                  <span className="muted">
                    {formatNum((ctx.usedContextTokens / ctx.contextWindow) * 100, 2)}%
                    {ctx.lastStepOnly ? ' (last step)' : ''}
                  </span>
                </div>
                <div className="ctx-bar" aria-label="Context breakdown">
                  <div
                    className="ctx-seg new"
                    style={{ width: `${Math.max(ctx.inputTokens > 0 ? 0.5 : 0, (ctx.inputTokens / ctx.contextWindow) * 100)}%` }}
                    title={`New input: ${formatNum(ctx.inputTokens)}`}
                  />
                  <div
                    className="ctx-seg read"
                    style={{ width: `${Math.max(ctx.cacheReadTokens > 0 ? 0.8 : 0, (ctx.cacheReadTokens / ctx.contextWindow) * 100)}%` }}
                    title={`Cache read: ${formatNum(ctx.cacheReadTokens)}`}
                  />
                  <div
                    className="ctx-seg write"
                    style={{ width: `${Math.max(ctx.cacheCreationTokens > 0 ? 0.5 : 0, (ctx.cacheCreationTokens / ctx.contextWindow) * 100)}%` }}
                    title={`Cache written: ${formatNum(ctx.cacheCreationTokens)}`}
                  />
                </div>
                <div className="ctx-legend">
                  <span><i className="leg-dot new" /> New input: {formatNum(ctx.inputTokens)}</span>
                  <span><i className="leg-dot read" /> Cache read: {formatNum(ctx.cacheReadTokens)}</span>
                  <span><i className="leg-dot write" /> Cache written: {formatNum(ctx.cacheCreationTokens)}</span>
                  <span><i className="leg-dot free" /> Free: {formatNum(Math.max(0, ctx.contextWindow - ctx.usedContextTokens))}</span>
                </div>
              </>
            ) : (
              <div className="muted small">
                {agentLabel(job.target)} does not report how much of the context is used.
              </div>
            )}

            {ctx.fileSizes && ctx.fileSizes.length > 0 && (
              <div className="file-sizes">
                {ctx.fileSizes.map((f) => (
                  <div key={f.name} className="file-size-row">
                    <span className="mono">{f.name}</span>
                    <span className="muted mono">
                      {formatBytes(f.bytes)} · ~{formatNum(f.estimatedTokens)} tokens (estimate)
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {job.routing && (
          <div>
            <h3 className="section-label">Automatically chosen model</h3>
            <p className="context-tokens">{difficultyLabel(job.routing.difficulty)} request: {job.routing.reasons.join('; ')}.</p>
            {job.routing.attempts.length > 1 && (
              <div className="file-sizes">
                {job.routing.attempts.map((a, i) => (
                  <div key={i} className="file-size-row">
                    <span>{i + 1}. {modelLabel(a.model)}, {effortLabel(a.effort)}{a.verdict === 'INCONCLUSIVE' ? ': inconclusive' : a.status === 'error' ? ': error' : ''}</span>
                    <span className="muted">{formatNum(a.tokens)} tokens</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <details className="tech-details">
          <summary>
            <span>Technical details</span>
            <ChevronDown size={15} />
          </summary>
          <div className="tech-content">
            <div className="meta-inline tech-meta">
              <span>Model: <span className="mono">{job.model}</span></span>
              <span>Source: <span className="mono">{job.source}</span></span>
            </div>
            <div>
              <div className="section-label tight">Prompt sent</div>
              <pre className="tech-pre">{job.prompt}</pre>
            </div>
            {job.response_text && (
              <div>
                <div className="section-label tight">JSON / raw text</div>
                <pre className="tech-pre">{job.response_text}</pre>
              </div>
            )}
            {job.denied_actions && job.denied_actions.length > 0 && (
              <div>
                <div className="section-label tight">Blocked actions</div>
                <pre className="tech-pre">{JSON.stringify(job.denied_actions, null, 2)}</pre>
              </div>
            )}
            {job.usage && (
              <div>
                <div className="section-label tight">
                  Usage {tokenSummary ? `(${tokenSummary})` : ''}
                </div>
                <pre className="tech-pre">{JSON.stringify(job.usage, null, 2)}</pre>
              </div>
            )}
          </div>
        </details>
      </div>
    </aside>
  );
}
