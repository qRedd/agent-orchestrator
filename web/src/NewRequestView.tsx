import { useEffect, useState } from 'react';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import { api, errorText } from './api';
import { agentLabel, difficultyLabel, effortLabel, modelLabel } from './format';
import type { AgentName, Routing, StatusInfo } from './types';

type ImageAspect = '1:1' | '16:9' | '9:16' | '4:3' | '3:4';

const ASPECT_OPTIONS: Array<{ value: ImageAspect; w: number; h: number }> = [
  { value: '1:1', w: 20, h: 20 },
  { value: '16:9', w: 28, h: 16 },
  { value: '9:16', w: 14, h: 24 },
  { value: '4:3', w: 24, h: 18 },
  { value: '3:4', w: 16, h: 22 },
];

interface NewRequestViewProps {
  statusInfo: StatusInfo | null;
  nowMs: number;
  initialType: 'cross_verify' | 'ask' | 'image';
  initialTarget: AgentName;
  /** Undefined: the model saved in Settings. */
  initialModel?: string;
  initialCwd: string;
  initialFilesText: string;
  initialDiffText: string;
  initialOriginalRequest?: string;
  initialPromptText: string;
  initialAspect?: ImageAspect;
  initialFilename?: string;
  initialNotice: string | null;
  onCreated: (jobId: string) => void;
  onCancel: () => void;
}

export function NewRequestView(props: NewRequestViewProps) {
  const [reqType, setReqType] = useState<'cross_verify' | 'ask' | 'image'>(props.initialType);
  const [target, setTarget] = useState<AgentName>(props.initialType === 'image' ? 'antigravity' : props.initialTarget);
  const [chosenModel, setModel] = useState<string | undefined>(props.initialModel);
  const [cwd, setCwd] = useState(props.initialCwd);
  const [filesText, setFilesText] = useState(props.initialFilesText);
  const [diffText, setDiffText] = useState(props.initialDiffText);
  const [originalRequest, setOriginalRequest] = useState(props.initialOriginalRequest ?? '');
  const [promptText, setPromptText] = useState(props.initialPromptText);
  const [aspect, setAspect] = useState<ImageAspect>(props.initialAspect ?? '1:1');
  const [filename, setFilename] = useState(props.initialFilename ?? '');
  const [chosenTimeout, setTimeoutSec] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [globalError, setGlobalError] = useState<string | null>(props.initialNotice);

  const effectiveTarget: AgentName = reqType === 'image' ? 'antigravity' : target;
  const saved = props.statusInfo?.settings;
  const model = chosenModel ?? (
    reqType === 'image' ? saved?.agyImageModel ?? 'gemini-4-neon-high'
    : target === 'claude' ? (reqType === 'ask' ? saved?.claudeAskModel : saved?.claudeVerifyModel) ?? 'auto'
    : (reqType === 'ask' ? saved?.agyAskModel : saved?.agyVerifyModel) ?? 'auto'
  );
  const timeoutText = chosenTimeout ?? String(saved?.timeoutSec ?? 300);
  const timeoutSec = Number(timeoutText);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const agentModels =
    effectiveTarget === 'claude'
      ? (props.statusInfo?.models?.claude ?? ['sonnet', 'opus'])
      : (props.statusInfo?.models?.antigravity ?? [
          'gemini-4-neon-high',
          'gemini-4-neon-medium',
          'gemini-4-neon-low',
          'gemini-4-carbon-high',
          'gemini-helium-medium',
        ]);
  // The model of an old request may be missing from the list, but it is the one that would be sent.
  const modelOptions = [...new Set([...(reqType === 'image' ? [] : ['auto']), ...agentModels, model])];

  const handleType = (next: 'cross_verify' | 'ask' | 'image') => {
    setReqType(next);
    setFieldErrors({});
    if (next !== reqType) setModel(undefined);
    if (next === 'image') setTarget('antigravity');
  };

  const handleTarget = (next: AgentName) => {
    setTarget(next);
    setModel(undefined);
  };

  const targetLimits = props.statusInfo?.rateLimits?.[effectiveTarget];
  const usesApiKey = effectiveTarget === 'claude' && saved?.claudeAuth === 'apiKey'; // not covered by these limits
  const highQuotaWarning = !usesApiKey && [targetLimits?.fiveHour, targetLimits?.weekly].some(
    (w) => (w?.utilizationPct ?? 0) >= 90 && !(w?.resetsAt && new Date(w.resetsAt).getTime() <= props.nowMs)
  );

  const [estimate, setEstimate] = useState<{ model: string; routing: Routing; unsentFiles: boolean } | null>(null);
  useEffect(() => {
    // For a question the answer also tells whether it is about files the agent cannot see.
    if (reqType === 'image' || (reqType === 'cross_verify' && model !== 'auto') || !promptText.trim()) {
      setEstimate(null);
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      api<NonNullable<typeof estimate>>('/api/estimate', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: reqType, target, text: promptText, cwd: cwd.trim(), diff: diffText,
          files: filesText.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean),
        }),
      })
        .then(setEstimate)
        .catch(() => { if (!ctrl.signal.aborted) setEstimate(null); });
    }, 350);
    return () => { window.clearTimeout(timer); ctrl.abort(); };
  }, [reqType, target, model, promptText, cwd, filesText, diffText]);

  const submit = async () => {
    if (busy) return;
    const errs: Record<string, string> = {};
    if (!promptText.trim()) {
      errs.prompt =
        reqType === 'cross_verify'
          ? 'Enter the claim to check.'
          : reqType === 'image'
          ? 'Describe the image you want.'
          : 'Enter the question.';
    }
    if (reqType === 'image') {
      if (promptText.length > 4000) errs.prompt = 'At most 4,000 characters.';
      if (filename.trim() && !/^[a-zA-Z0-9_-]+$/.test(filename.trim())) {
        errs.filename = 'Only letters, digits, "-" and "_" (no path or extension).';
      }
    }
    const files = filesText.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
    if (reqType === 'cross_verify') {
      if (files.length === 0 && !diffText.trim()) errs.files = 'Send at least one file or a diff.';
      if (files.length > 0 && !cwd.trim()) errs.cwd = 'Enter the project folder (full path).';
    }
    if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 1800) {
      errs.timeout = 'Enter a whole number from 10 to 1800.';
      setOptionsOpen(true);
    }
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return;
    }

    setFieldErrors({});
    setGlobalError(null);
    setBusy(true);
    try {
      const endpoint =
        reqType === 'cross_verify'
          ? '/api/cross-verify'
          : reqType === 'image'
          ? '/api/generate-image'
          : '/api/ask';
      const payload =
        reqType === 'cross_verify'
          ? {
              caller: 'user', source: 'ui', target, model,
              claim: promptText.trim(), cwd: cwd.trim(),
              files: files.length > 0 ? files : undefined,
              diff: diffText.trim() ? diffText : undefined,
              originalRequest: originalRequest.trim() || undefined,
              timeoutSec,
            }
          : reqType === 'image'
          ? {
              caller: 'user', source: 'ui', model,
              prompt: promptText.trim(),
              aspect,
              filename: filename.trim() || undefined,
              timeoutSec,
            }
          : {
              caller: 'user', source: 'ui', target, model,
              prompt: promptText.trim(),
              timeoutSec,
            };

      const data = await api<{ job: { id: string } }>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      props.onCreated(data.job.id);
    } catch (err) {
      setGlobalError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="form-pane">
      <div className="list-header">
        <h1>New request</h1>
      </div>

      {highQuotaWarning && (
        <div className="warn-box spaced">
          <AlertTriangle size={15} />
          <span>
            {agentLabel(effectiveTarget)} has used at least 90% of its limit.
            You can still send the request.
          </span>
        </div>
      )}

      <form
        className="form-grid"
        noValidate // submit() checks everything, also what sits in the closed section
        onSubmit={(e) => { e.preventDefault(); void submit(); }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            void submit();
          }
        }}
      >
        <div className="seg-control" role="group" aria-label="Request type">
          {([['cross_verify', 'Check'], ['ask', 'Question'], ['image', 'Image']] as const).map(([type, label]) => (
            <button key={type} type="button" className={`seg-btn ${reqType === type ? 'active' : ''}`} aria-pressed={reqType === type} onClick={() => handleType(type)}>
              {label}
            </button>
          ))}
        </div>

        {reqType !== 'image' && (
          <div className="field">
            <span className="field-title">Who answers</span>
            <div className="agent-picker" role="group" aria-label="Who answers">
              <button type="button" className={`agent-card ${target === 'antigravity' ? 'selected agy' : ''}`} aria-pressed={target === 'antigravity'} onClick={() => handleTarget('antigravity')}>
                <span className="agent-dot antigravity" /><span>Antigravity</span>
              </button>
              <button type="button" className={`agent-card ${target === 'claude' ? 'selected claude' : ''}`} aria-pressed={target === 'claude'} onClick={() => handleTarget('claude')}>
                <span className="agent-dot claude" /><span>Claude</span>
              </button>
            </div>
          </div>
        )}

        <div className="field">
          <label htmlFor="prompt-input">
            {reqType === 'cross_verify' ? 'Claim to check' : reqType === 'image' ? 'Image description' : 'Question'}
          </label>
          <textarea id="prompt-input" rows={4} value={promptText} onChange={(e) => setPromptText(e.target.value)} aria-invalid={Boolean(fieldErrors.prompt)} />
          {fieldErrors.prompt && <span className="field-err" role="alert">{fieldErrors.prompt}</span>}
          {estimate && model === 'auto' && (
            <span className="field-hint" aria-live="polite">
              {difficultyLabel(estimate.routing.difficulty)} request ({estimate.routing.reasons.join('; ')}): {modelLabel(estimate.model)}, {effortLabel(estimate.routing.effort)}.
            </span>
          )}
          {estimate?.unsentFiles && (
            <div className="warn-box">
              <AlertTriangle size={16} />
              <span>
                A question does not send files, so the agent cannot see your project. Paste the code into the question or choose{' '}
                <button type="button" className="link-btn" onClick={() => handleType('cross_verify')}>Check</button>, where you can add files.
              </span>
            </div>
          )}
        </div>

        {reqType === 'image' && (
          <>
            <div className="field">
              <span className="field-title" id="aspect-label">Aspect ratio</span>
              <div className="aspect-grid" role="group" aria-labelledby="aspect-label">
                {ASPECT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`aspect-btn ${aspect === opt.value ? 'active' : ''}`}
                    aria-pressed={aspect === opt.value}
                    onClick={() => setAspect(opt.value)}
                  >
                    <span className="aspect-box" style={{ width: opt.w, height: opt.h }} />
                    <span className="mono">{opt.value}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="field narrow">
              <label htmlFor="filename-input">File name (optional, no extension)</label>
              <input
                id="filename-input"
                type="text"
                className="mono"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
                placeholder="e.g. logo-concept"
              />
              {fieldErrors.filename && <span className="field-err" role="alert">{fieldErrors.filename}</span>}
            </div>
          </>
        )}

        {reqType === 'cross_verify' && (
          <>
            <div className="field">
              <label htmlFor="cwd-input">Project folder</label>
              <input id="cwd-input" type="text" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="C:\Projects\my-app" />
              {fieldErrors.cwd && <span className="field-err" role="alert">{fieldErrors.cwd}</span>}
              {props.statusInfo && props.statusInfo.recentCwds.length > 0 && (
                <div className="chips">
                  {props.statusInfo.recentCwds.map((p) => (
                    <button type="button" key={p} className="chip mono" onClick={() => setCwd(p)}>{p}</button>
                  ))}
                </div>
              )}
            </div>
            <div className="field">
              <label htmlFor="files-input">Files (one per line or separated by commas)</label>
              <textarea id="files-input" rows={2} value={filesText} onChange={(e) => setFilesText(e.target.value)} className="mono" placeholder="src/avg.js" />
              {fieldErrors.files && <span className="field-err" role="alert">{fieldErrors.files}</span>}
            </div>
            <div className="field">
              <label htmlFor="diff-input">Diff (optional)</label>
              <textarea id="diff-input" rows={4} value={diffText} onChange={(e) => setDiffText(e.target.value)} className="mono" placeholder="diff --git a/file.js b/file.js ..." />
            </div>
            <div className="field">
              <label htmlFor="original-input">Original request (optional)</label>
              <textarea id="original-input" rows={3} value={originalRequest} onChange={(e) => setOriginalRequest(e.target.value)} placeholder="Limit the discount to 50% and keep two decimals." />
              <span className="field-hint">What you first asked for. The check then also looks at whether the code does it, not only at the claim.</span>
            </div>
          </>
        )}

        <details className="tech-details" open={optionsOpen} onToggle={(e) => setOptionsOpen(e.currentTarget.open)}>
          <summary><span>Model and time limit</span><ChevronDown size={15} /></summary>
          <div className="tech-content row-2">
            <div className="field">
              <label htmlFor="model-select">Model</label>
              <select id="model-select" value={model} onChange={(e) => setModel(e.target.value)}>
            {modelOptions.map((m) => (
                  <option key={m} value={m}>{modelLabel(m)}</option>
            ))}
              </select>
              {model === 'auto' && <span className="field-hint">Chooses the model and effort by difficulty, without extra tokens.</span>}
            </div>
            <div className="field">
              <label htmlFor="timeout-input">Time limit (10–1800 seconds)</label>
              <input id="timeout-input" type="number" min={10} max={1800} value={timeoutText} onChange={(e) => setTimeoutSec(e.target.value)} aria-invalid={Boolean(fieldErrors.timeout)} />
              {fieldErrors.timeout && <span className="field-err" role="alert">{fieldErrors.timeout}</span>}
            </div>
          </div>
        </details>

        {globalError && <div className="error-box">{globalError}</div>}

        <div className="actions">
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? 'Sending...' : reqType === 'image' ? 'Generate' : 'Send'}
          </button>
          <button type="button" className="btn" onClick={props.onCancel}>Cancel</button>
          <span className="muted small">Ctrl+Enter</span>
        </div>
      </form>
    </main>
  );
}
