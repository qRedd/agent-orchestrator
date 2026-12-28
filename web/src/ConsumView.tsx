import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, errorText } from './api';
import { agentLabel, formatCost, formatNum, LOCALE, modelLabel } from './format';
import { LoadError } from './LoadError';
import type { AgentRateLimits, ConsumptionData, LimitWindow, StatusInfo } from './types';

function formatUpdatedAgo(iso: string | undefined, nowMs: number): string {
  if (!iso) return 'no data';
  const mins = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 60000));
  if (mins < 1) return 'updated just now';
  if (mins < 60) return `updated ${mins} min ago`;
  return `updated ${Math.floor(mins / 60)} h ago`;
}

function formatReset(resetsAt: string | null): string {
  if (!resetsAt) return 'Reset: not available';
  const ms = new Date(resetsAt).getTime();
  if (Number.isNaN(ms)) return 'Reset: not available';
  const d = new Date(ms);
  return `Resets: ${d.toLocaleString(LOCALE, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
}

function isPastReset(win: LimitWindow | null, nowMs: number): boolean {
  if (!win?.resetsAt) return false;
  return new Date(win.resetsAt).getTime() <= nowMs;
}

function pctTone(pct: number | null): 'neutral' | 'warn' | 'err' {
  if (pct === null) return 'neutral';
  if (pct >= 90) return 'err';
  if (pct >= 70) return 'warn';
  return 'neutral';
}

function WindowBar({ label, win, nowMs }: { label: string; win: LimitWindow | null; nowMs: number }) {
  if (!win || win.status === 'disabled' || win.status === 'unavailable' || win.utilizationPct === null) {
    return (
      <div className="quota-row">
        <div className="quota-meta">
          <span>{label}</span>
          <span className="muted">Not available</span>
        </div>
        <div className="quota-track"><div className="quota-fill neutral" style={{ width: '0%' }} /></div>
      </div>
    );
  }
  const past = isPastReset(win, nowMs);
  const tone = past ? 'neutral' : pctTone(win.utilizationPct);
  return (
    <div className="quota-row">
      <div className="quota-meta">
        <span>{label}</span>
        <span className={past ? 'muted' : `pct-text ${tone}`}>
          {past ? 'Waiting for an update' : `${Math.round(win.utilizationPct)}% used`}
        </span>
      </div>
      <div className="quota-track">
        <div className={`quota-fill ${tone}`} style={{ width: past ? '0%' : `${Math.min(100, Math.max(0, win.utilizationPct))}%` }} />
      </div>
      {!past && <div className="quota-reset">{formatReset(win.resetsAt)}</div>}
    </div>
  );
}

function LimitCard({
  title,
  agent,
  limits,
  nowMs,
}: {
  title: string;
  agent: 'claude' | 'antigravity';
  limits: AgentRateLimits | undefined;
  nowMs: number;
}) {
  return (
    <section className="consum-card">
      <div className="consum-card-head">
        <div className="actions">
          <span className={`agent-dot ${agent}`} />
          <strong>{title}</strong>
        </div>
        <span className="muted small">
          {limits ? formatUpdatedAgo(limits.updatedAt, nowMs) : 'no data'}
        </span>
      </div>
      {limits ? (
        <div className="stack">
          <WindowBar label="5 hours" win={limits.fiveHour} nowMs={nowMs} />
          <WindowBar label="7 days" win={limits.weekly} nowMs={nowMs} />
          {limits.secondaryGroup && (
            <div className="secondary-group">
              <div className="muted small">{limits.secondaryGroup.name}</div>
              <WindowBar label="5 hours" win={limits.secondaryGroup.fiveHour} nowMs={nowMs} />
              <WindowBar label="7 days" win={limits.secondaryGroup.weekly} nowMs={nowMs} />
            </div>
          )}
        </div>
      ) : (
        <div className="muted small">
          Not available (nothing has been reported yet).
        </div>
      )}
    </section>
  );
}

export function ConsumView({
  version,
  rateLimits,
  nowMs,
  onOpenJob,
  onRefreshUsage,
}: {
  version: number;
  rateLimits: StatusInfo['rateLimits'] | undefined;
  nowMs: number;
  onOpenJob: (jobId: string) => void;
  onRefreshUsage: () => Promise<void>;
}) {
  const [days, setDays] = useState<1 | 7 | 30>(7);
  const [data, setData] = useState<ConsumptionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const d = await api<ConsumptionData>(`/api/consumption?days=${days}`, { signal });
      if (!signal?.aborted) setData(d);
    } catch (err) {
      if (!signal?.aborted) setError(errorText(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [days]);

  const shownLoad = useRef<typeof load | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    if (shownLoad.current !== load) setLoading(true); // a request that ended updates the numbers quietly
    shownLoad.current = load;
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load, version]);

  const handleRefresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      await onRefreshUsage();
    } catch (err) {
      setRefreshError(errorText(err));
    } finally {
      setRefreshing(false);
    }
  };

  const maxDayTotal = Math.max(1, ...(data?.byDay ?? []).map((d) => d.claude + d.antigravity));

  return (
    <main className="consum-pane">
      <div className="list-header">
        <div>
          <h1>Usage</h1>
          <div className="list-meta">
            The limits cover everything your account uses, not only the orchestrator.
          </div>
        </div>
        <button type="button" className="btn sm" onClick={() => void handleRefresh()} disabled={refreshing}>
          <RefreshCw size={13} className={refreshing ? 'spin' : ''} />
          <span>Refresh limits</span>
        </button>
      </div>

      {refreshError && <LoadError message={refreshError} onRetry={() => void handleRefresh()} />}

      <div className="consum-grid">
        <LimitCard title="Claude" agent="claude" limits={(rateLimits ?? data?.rateLimits)?.claude} nowMs={nowMs} />
        <LimitCard title="Antigravity" agent="antigravity" limits={(rateLimits ?? data?.rateLimits)?.antigravity} nowMs={nowMs} />
      </div>

      <div className="list-header sub">
        <h2>Cost and tokens through the orchestrator</h2>
        <div className="actions" role="group" aria-label="Period">
          {([1, 7, 30] as const).map((d) => (
            <button key={d} type="button" className={`btn sm ${days === d ? 'primary' : ''}`} aria-pressed={days === d} onClick={() => setDays(d)}>
              {d === 1 ? 'Today' : `${d} days`}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <LoadError message={`The statistics could not be loaded. ${error}`} onRetry={() => { setLoading(true); void load(); }} />
      ) : loading || !data ? (
        <div className="muted">Loading statistics...</div>
      ) : (
        <>
          <div className="cost-summary">
            <div><span className="muted">Estimated total cost</span><strong>{data.cost.jobs > 0 ? formatCost(data.cost.totalUsd) : '–'}</strong></div>
            <div><span className="muted">Average per request</span><strong>{data.cost.jobs > 0 ? formatCost(data.cost.totalUsd / data.cost.jobs) : '–'}</strong></div>
            <div><span className="muted">Requests with a cost</span><strong>{formatNum(data.cost.jobs)}</strong></div>
          </div>
          <p className="cost-note">
            At API prices from {new Date(`${data.cost.pricesAsOf}T12:00:00`).toLocaleDateString(LOCALE)}. Requests covered by a subscription are not paid separately; Claude requests made with an API key are.
          </p>

          <div className="consum-section">
            <h3 className="section-label">Tokens by day</h3>
            <div className="chart-legend"><span><i className="agent-dot claude" /> Claude</span><span><i className="agent-dot antigravity" /> Antigravity</span></div>
            {data.byDay.length === 0 ? (
              <div className="muted small">No usage in this period.</div>
            ) : (
              <div className="bar-chart">
                {data.byDay.map((d) => {
                  const total = d.claude + d.antigravity;
                  const cPct = (d.claude / maxDayTotal) * 100;
                  const aPct = (d.antigravity / maxDayTotal) * 100;
                  return (
                    <div key={d.day} className="bar-col" role="img" aria-label={`${new Date(`${d.day}T12:00:00`).toLocaleDateString(LOCALE, { day: 'numeric', month: 'long' })}: Claude ${formatNum(d.claude)} tokens, Antigravity ${formatNum(d.antigravity)} tokens`} title={`Claude ${formatNum(d.claude)}, Antigravity ${formatNum(d.antigravity)} tokens`}>
                      <div className="bar-track-v">
                        {d.antigravity > 0 && <div className="bar-seg agy" style={{ height: `${aPct}%` }} />}
                        {d.claude > 0 && <div className="bar-seg claude" style={{ height: `${cPct}%` }} />}
                      </div>
                      <span className="bar-value">{formatNum(total)}</span>
                      <span className="bar-label">{new Date(`${d.day}T12:00:00`).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' })}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="consum-section">
            <h3 className="section-label">By agent and model</h3>
            <div className="simple-table-wrap">
              <table className="simple-table">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Model</th>
                    <th className="num">Requests</th>
                    <th className="num">Cost</th>
                    <th className="num">New input</th>
                    <th className="num">Cache read</th>
                    <th className="num">Cache written</th>
                    <th className="num">Output</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(data.byModel).length === 0 ? (
                    <tr><td colSpan={8} className="muted">No data.</td></tr>
                  ) : (
                    Object.entries(data.byModel).map(([key, rec]) => (
                      <tr key={key}>
                        <td>
                          <span className="icon-line"><span className={`agent-dot ${rec.agent}`} />{agentLabel(rec.agent)}</span>
                        </td>
                        <td>{modelLabel(key.split(':').slice(1).join(':'))}</td>
                        <td className="num">{rec.jobs}</td>
                        <td className="num">{rec.costUsd === null ? '–' : formatCost(rec.costUsd)}</td>
                        <td className="num">{formatNum(rec.input)}</td>
                        <td className="num">{formatNum(rec.cacheRead)}</td>
                        <td className="num">{formatNum(rec.cacheWrite)}</td>
                        <td className="num">{formatNum(rec.output)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="consum-section">
            <h3 className="section-label">Most expensive requests</h3>
            {data.topJobs.length === 0 ? (
              <div className="muted small">No requests with usage data.</div>
            ) : (
              <div className="row-list">
                {data.topJobs.map((j) => (
                  <button key={j.id} type="button" className="top-job-row" onClick={() => onOpenJob(j.id)}>
                    <span className="row-title">{j.headline || '(no text)'}</span>
                    <span className="muted">{modelLabel(j.model)}</span>
                    <span className="muted">{formatNum(j.totalTokens)} tokens</span>
                    <span>{j.costUsd === null ? '–' : formatCost(j.costUsd)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </main>
  );
}
