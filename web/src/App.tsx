import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Gauge,
  Image as ImageIcon,
  List,
  Menu,
  MessageSquare,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import { ConsumView } from './ConsumView';
import { DetailPanel } from './DetailPanel';
import { api, errorText } from './api';
import { agentLabel, applyTheme, formatCost, formatDuration, modelLabel, plural, readTheme, LOCALE, type Theme, searchable } from './format';
import { jobStatus } from './jobStatus';
import { ImagesView } from './ImagesView';
import { Modal } from './Modal';
import { NewRequestView } from './NewRequestView';
import { SettingsView } from './SettingsView';
import { Elapsed, useNow } from './useNow';
import type { AgentName, AgentRateLimits, Job, LimitWindow, StatusInfo } from './types';

type View = 'activity' | 'new' | 'consum' | 'images' | 'settings';

function formatRelative(iso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} min ago`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH} h ago`;
  return `${Math.floor(diffH / 24)} d ago`;
}

function dayGroupLabel(iso: string, today: string): string {
  const d = new Date(iso);
  const now = new Date(today);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const deltaDays = Math.round((startOfToday - startOfDay) / 86400000);
  if (deltaDays === 0) return 'Today';
  if (deltaDays === 1) return 'Yesterday';
  return d.toLocaleDateString(LOCALE, { day: 'numeric', month: 'long', year: 'numeric' });
}

function rowHeadline(job: Job): string {
  if (job.type === 'cross_verify' && job.claim) return job.claim;
  const firstLine = (job.prompt || '').split(/\r?\n/)[0]?.trim();
  return firstLine || '(no text)';
}

function compactWin(win: LimitWindow | null | undefined, nowMs: number): { text: string; tone: 'neutral' | 'warn' | 'err'; title?: string } {
  if (!win || win.status === 'disabled' || win.status === 'unavailable' || win.utilizationPct === null) {
    return { text: '–', tone: 'neutral', title: 'Not available' };
  }
  if (win.resetsAt && new Date(win.resetsAt).getTime() <= nowMs) {
    return { text: '–', tone: 'neutral', title: 'The limit has been reset; waiting for the new value' };
  }
  const pct = Math.round(win.utilizationPct);
  const tone = pct >= 90 ? 'err' : pct >= 70 ? 'warn' : 'neutral';
  return { text: `${pct}%`, tone };
}

function UsageMini({ agent, label, limits, nowMs }: {
  agent: 'claude' | 'antigravity';
  label: string;
  limits: AgentRateLimits | undefined;
  nowMs: number;
}) {
  const rows = [
    { name: '5 h', win: limits?.fiveHour },
    { name: '7 d', win: limits?.weekly },
  ];
  return (
    <div className="usage-mini">
      <div className="usage-mini-name"><span className={`agent-dot ${agent}`} />{label}</div>
      {rows.map(({ name, win }) => {
        const c = compactWin(win, nowMs);
        return (
          <div key={name} className="usage-mini-row" title={c.title}>
            <span>{name}</span>
            <span className="quota-track"><span className={`quota-fill ${c.tone}`} style={{ width: c.text.endsWith('%') ? c.text : '0%' }} /></span>
            <span className={`usage-mini-pct ${c.tone}`}>{c.text}</span>
          </div>
        );
      })}
    </div>
  );
}

const TYPE_LABEL: Record<Job['type'], string> = { cross_verify: 'Check', ask: 'Question', image: 'Image' };

function RowIcon({ job }: { job: Job }) {
  if (job.type === 'image' && job.status === 'completed') {
    return <img className="row-icon" src={`/api/images/${encodeURIComponent(job.id)}/file`} alt="" loading="lazy" />;
  }
  const Icon = job.type === 'image' ? ImageIcon : job.type === 'ask' ? MessageSquare : ShieldCheck;
  return <span className="row-icon" aria-hidden="true"><Icon size={18} /></span>;
}

const NAV = [
  { id: 'activity', label: 'Activity', Icon: List },
  { id: 'images', label: 'Images', Icon: ImageIcon },
  { id: 'consum', label: 'Usage', Icon: Gauge },
  { id: 'settings', label: 'Settings', Icon: Settings },
] as const;

export function App() {
  const [view, setView] = useState<View>('activity');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [statusInfo, setStatusInfo] = useState<StatusInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [apiError, setApiError] = useState<string | null>(null);
  const [orchestratorOffline, setOrchestratorOffline] = useState(false);
  const [sseState, setSseState] = useState<'connecting' | 'open' | 'closed'>('connecting');
  // Coarse on purpose: running requests count their own seconds.
  const nowMs = useNow(30_000);
  const today = new Date(nowMs).toDateString();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);
  /** Grows when an image appears or disappears, so that the gallery loads again. */
  const [imagesVersion, setImagesVersion] = useState(0);
  /** Grows when a request ends or disappears, so that the costs load again. */
  const [usageVersion, setUsageVersion] = useState(0);
  /** A request older than the loaded list, opened from Consum. */
  const [olderJob, setOlderJob] = useState<Job | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [verifyingIso, setVerifyingIso] = useState(false);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [filterAgent, setFilterAgent] = useState('');
  const [filterType, setFilterType] = useState('');
  const [filterVerdict, setFilterVerdict] = useState('');

  // Prefill state for NewRequestView
  const [formKey, setFormKey] = useState(0);
  const [formInit, setFormInit] = useState<{
    type: 'cross_verify' | 'ask' | 'image';
    target: AgentName;
    model?: string;
    cwd: string;
    filesText: string;
    diffText: string;
    originalRequest?: string;
    promptText: string;
    aspect?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
    filename?: string;
    notice: string | null;
  }>({
    type: 'cross_verify',
    target: 'antigravity',
    cwd: '',
    filesText: '',
    diffText: '',
    promptText: '',
    notice: null,
  });

  const esRef = useRef<EventSource | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [status, list] = await Promise.all([api<StatusInfo & Record<string, unknown>>('/api/status'), api<{ jobs: Job[] }>('/api/jobs?limit=200')]);
      setStatusInfo(status);
      setJobs(list.jobs);
      setOrchestratorOffline(false);
      setApiError(null);
    } catch (err) {
      setOrchestratorOffline(Boolean((err as { offline?: boolean }).offline));
      setApiError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadData(); }, [loadData]);

  useEffect(() => {
    let closed = false;
    let retryTimer: number | undefined;
    let connectedBefore = false;

    const connect = () => {
      if (closed) return;
      setSseState('connecting');
      const es = new EventSource('/api/events', { withCredentials: true });
      esRef.current = es;

      es.addEventListener('connected', () => {
        setSseState('open');
        setOrchestratorOffline(false);
        if (connectedBefore) void loadData();
        connectedBefore = true;
      });
      es.addEventListener('stats', (ev) => {
        try {
          const stats = JSON.parse((ev as MessageEvent).data) as StatusInfo['stats'];
          setStatusInfo((prev) => (prev ? { ...prev, stats } : prev));
        } catch {}
      });
      es.addEventListener('rate_limits', (ev) => {
        try {
          const rateLimits = JSON.parse((ev as MessageEvent).data) as StatusInfo['rateLimits'];
          setStatusInfo((prev) => (prev ? { ...prev, rateLimits } : prev));
        } catch {}
      });
      es.addEventListener('job', (ev) => {
        try {
          const updated = JSON.parse((ev as MessageEvent).data) as Job;
          if (updated.status !== 'pending' && updated.status !== 'running') setUsageVersion((v) => v + 1);
          if (updated.type === 'image' && updated.status === 'completed') setImagesVersion((v) => v + 1);
          setOlderJob((prev) => (prev?.id === updated.id ? updated : prev));
          setJobs((prev) => {
            const idx = prev.findIndex((j) => j.id === updated.id);
            if (idx === -1) {
              const at = prev.findIndex((j) => j.created_at < updated.created_at);
              return at === -1 ? [...prev, updated] : [...prev.slice(0, at), updated, ...prev.slice(at)];
            }
            const copy = prev.slice();
            copy[idx] = updated;
            return copy;
          });
        } catch {}
      });
      es.addEventListener('job_deleted', (ev) => {
        try {
          const { id } = JSON.parse((ev as MessageEvent).data) as { id: string };
          setImagesVersion((v) => v + 1);
          setUsageVersion((v) => v + 1);
          setJobs((prev) => prev.filter((j) => j.id !== id));
          setOlderJob((prev) => (prev?.id === id ? null : prev));
        } catch {}
      });
      es.onerror = () => {
        setSseState('closed');
        es.close();
        if (closed) return;
        // An event stream does not tell why it failed. Asking separately also renews the session after a restart.
        const retry = (ms: number) => { if (!closed) retryTimer = window.setTimeout(connect, ms); };
        api('/api/health').then(
          () => retry(500),
          () => {
            setOrchestratorOffline(true);
            retry(2500);
          }
        );
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      esRef.current?.close();
    };
  }, [loadData]);

  // The new limits arrive through the event stream. Nothing runs while the window is hidden.
  useEffect(() => {
    if (loading) return; // the list comes first
    const refresh = () => {
      if (document.visibilityState === 'visible') void api('/api/usage/refresh', { method: 'POST' }).catch(() => {});
    };
    refresh();
    const id = window.setInterval(refresh, 2 * 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loading]);

  const hasFilters = Boolean(searchQuery.trim() || filterAgent || filterType || filterVerdict);

  const filteredJobs = useMemo(() => {
    const q = searchable(searchQuery.trim());
    return jobs.filter((j) => {
      if (filterAgent && j.target !== filterAgent && j.caller !== filterAgent) return false;
      if (filterType && j.type !== filterType) return false;
      if (filterVerdict && j.verdict !== filterVerdict) return false;
      if (q) {
        const hay = searchable(`${j.claim || ''} ${j.prompt || ''} ${j.model} ${j.files.join(' ')}`);
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [jobs, searchQuery, filterAgent, filterType, filterVerdict]);

  const activeJobs = useMemo(() => filteredJobs.filter((j) => j.status === 'pending' || j.status === 'running'), [filteredJobs]);
  const historyGroups = useMemo(() => {
    const map = new Map<string, Job[]>();
    for (const j of filteredJobs) {
      if (j.status === 'pending' || j.status === 'running') continue;
      const label = dayGroupLabel(j.created_at, today);
      const arr = map.get(label) ?? [];
      arr.push(j);
      map.set(label, arr);
    }
    return Array.from(map.entries());
  }, [filteredJobs, today]);

  const orderedVisibleIds = useMemo(
    () => [...activeJobs, ...historyGroups.flatMap(([, list]) => list)].map((j) => j.id),
    [activeJobs, historyGroups]
  );

  const selectedJob = useMemo(
    () => (view === 'activity' ? jobs.find((j) => j.id === selectedJobId) ?? (olderJob?.id === selectedJobId ? olderJob : null) : null),
    [jobs, olderJob, selectedJobId, view]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (document.querySelector('dialog[open]:not(.palette)')) return;
        setPaletteOpen((o) => !o);
        setPaletteQuery('');
        setPaletteIndex(0);
        return;
      }
      if (document.querySelector('dialog[open]')) return; // the dialog handles its own keys
      if (e.key === 'Escape') {
        if (menuOpen) setMenuOpen(false);
        else if (selectedJobId) setSelectedJobId(null);
        return;
      }
      if (view !== 'activity' || paletteOpen) return;
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (orderedVisibleIds.length === 0) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const idx = selectedJobId ? orderedVisibleIds.indexOf(selectedJobId) : -1;
        const nextIdx =
          e.key === 'ArrowDown'
            ? Math.min(orderedVisibleIds.length - 1, idx + 1)
            : Math.max(0, idx <= 0 ? 0 : idx - 1);
        const nextId = orderedVisibleIds[nextIdx];
        setSelectedJobId(nextId);
        const row = document.getElementById(`job-${nextId}`);
        row?.querySelector<HTMLElement>('.row-open')?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: 'nearest' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen, menuOpen, selectedJobId, view, orderedVisibleIds]);

  const handleCancel = async (jobId: string, ev?: React.MouseEvent) => {
    ev?.stopPropagation();
    await api(`/api/jobs/${jobId}/cancel`, { method: 'POST' }).catch((err) => setApiError(errorText(err)));
  };

  const openJob = async (id: string) => {
    if (!jobs.some((j) => j.id === id)) {
      try {
        setOlderJob((await api<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`)).job);
      } catch (err) {
        setApiError(errorText(err));
        return;
      }
    }
    setSelectedJobId(id);
    setView('activity');
  };

  /** Returns true when the image cannot go to the Recycle Bin and only a permanent delete is left. */
  const deleteJob = async (id: string, force: boolean): Promise<boolean> => {
    try {
      await api(`/api/jobs/${encodeURIComponent(id)}${force ? '?force=true' : ''}`, { method: 'DELETE' });
      setJobs((prev) => prev.filter((j) => j.id !== id));
      setOlderJob(null);
      setSelectedJobId(null);
    } catch (err) {
      if (!force && (err as { data?: { canForceDelete?: boolean } }).data?.canForceDelete) return true;
      setApiError(errorText(err));
    }
    return false;
  };

  const openNew = (preset?: Partial<typeof formInit>) => {
    setFormInit({
      type: preset?.type ?? 'cross_verify',
      target: preset?.target ?? 'antigravity',
      model: preset?.model,
      cwd: preset?.cwd ?? '',
      filesText: preset?.filesText ?? '',
      diffText: preset?.diffText ?? '',
      originalRequest: preset?.originalRequest,
      promptText: preset?.promptText ?? '',
      aspect: preset?.aspect,
      filename: preset?.filename,
      notice: preset?.notice ?? null,
    });
    setFormKey((k) => k + 1);
    setMenuOpen(false);
    setView('new');
  };

  const handleRerun = (job: Job) => {
    openNew({
      type: job.type,
      target: job.target,
      model: job.routing ? 'auto' : job.model,
      cwd: job.cwd || '',
      filesText: (job.files || []).join('\n'),
      diffText: job.diff_text || '',
      originalRequest: job.original_request ?? undefined,
      promptText: job.type === 'cross_verify' ? (job.claim || job.prompt) : job.prompt,
      aspect: job.image_meta?.aspect,
      notice: job.diff_present && !job.diff_text ? 'The diff of the earlier request was not saved. Paste it again.' : null,
    });
  };

  const handleVerifyIsolation = async () => {
    setVerifyingIso(true);
    try {
      const d = await api<{ agyIsolation: StatusInfo['agyIsolation'] }>('/api/agy/verify-isolation', { method: 'POST' });
      setStatusInfo((prev) => (prev ? { ...prev, agyIsolation: d.agyIsolation } : prev));
    } catch (err) {
      const state = (err as { data?: { agyIsolation?: StatusInfo['agyIsolation'] } }).data?.agyIsolation;
      if (state) setStatusInfo((prev) => (prev ? { ...prev, agyIsolation: state } : prev));
      setApiError(errorText(err));
    } finally {
      setVerifyingIso(false);
    }
  };

  const refreshUsage = async () => {
    const d = await api<Pick<StatusInfo, 'rateLimits'>>('/api/usage/refresh?force=true', { method: 'POST' });
    setStatusInfo((prev) => (prev ? { ...prev, rateLimits: d.rateLimits } : prev));
  };

  const renderRow = (job: Job) => {
    const isActive = job.status === 'pending' || job.status === 'running';
    const { label, tone, Icon, spin } = jobStatus(job);
    const isSelected = selectedJobId === job.id;
    return (
      <div
        key={job.id}
        id={`job-${job.id}`}
        className={`job-row ${isSelected ? 'selected' : ''} ${isActive ? 'active-job' : ''}`}
        onClick={() => setSelectedJobId(job.id)}
      >
        <RowIcon job={job} />
        <div className="row-main">
          {/* The keyboard way in; its click reaches the row. */}
          <button type="button" className="row-open" aria-current={isSelected || undefined}>
            <span className="row-title">{rowHeadline(job)}</span>
          </button>
          <div className="row-meta">
            <span>{TYPE_LABEL[job.type]}</span>
            <span className="row-agents">
              <span className={`agent-name ${job.caller}`}>{agentLabel(job.caller)}</span>
              <span role="img" aria-label="to">→</span>
              <span className={`agent-name ${job.target}`}>{agentLabel(job.target)}</span>
            </span>
            <span>{isActive ? <Elapsed since={job.started_at || job.created_at} /> : formatDuration(job.duration_ms)}</span>
            {!isActive && job.cost_usd !== null && <span title="Estimated cost at API prices">{formatCost(job.cost_usd)}</span>}
            {!isActive && <span>{formatRelative(job.created_at, nowMs)}</span>}
          </div>
        </div>
        <span className={`status-pill ${tone}`}><Icon size={13} className={spin ? 'spin' : undefined} />{label}</span>
        {isActive && (
          <button type="button" className="btn danger sm" onClick={(ev) => void handleCancel(job.id, ev)}>Cancel</button>
        )}
      </div>
    );
  };

  const paletteMatches = useMemo(() => {
    const q = searchable(paletteQuery.trim());
    return jobs.filter((j) => !q || searchable(`${j.claim || ''} ${j.prompt || ''} ${j.model}`).includes(q)).slice(0, 8);
  }, [jobs, paletteQuery]);

  const closePalette = () => setPaletteOpen(false);
  const paletteItems: Array<{ id: string; label: string; hint: string; run: () => void }> = [
    { id: 'new', label: 'New request', hint: 'Action', run: () => openNew() },
    { id: 'consum', label: 'Open Usage', hint: 'Screen', run: () => navTo('consum') },
    { id: 'issues', label: 'Filter: Problems found', hint: 'Filter', run: () => { setFilterVerdict('ISSUES'); navTo('activity'); } },
  ].filter((a) => searchable(a.label).includes(searchable(paletteQuery.trim())));
  for (const j of paletteMatches) {
    paletteItems.push({ id: j.id, label: rowHeadline(j), hint: modelLabel(j.model), run: () => { setSelectedJobId(j.id); navTo('activity'); } });
  }
  const paletteActive = Math.min(paletteIndex, paletteItems.length - 1);
  const runPaletteItem = (index: number) => {
    const item = paletteItems[index];
    if (!item) return;
    closePalette();
    item.run();
    // The closed dialog gives the focus back to the old button; the user has moved on to another place.
    window.setTimeout(() => {
      const target = document.querySelector<HTMLElement>('.detail-pane') ?? document.querySelector<HTMLElement>('main');
      if (!target) return;
      target.tabIndex = -1;
      target.focus();
    }, 0);
  };
  const onPaletteKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runPaletteItem(paletteActive);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (paletteItems.length === 0) return;
    const next = (paletteActive + (e.key === 'ArrowDown' ? 1 : -1) + paletteItems.length) % paletteItems.length;
    setPaletteIndex(next);
    document.getElementById(`palette-${next}`)?.scrollIntoView({ block: 'nearest' });
  };

  const navTo = (next: View) => {
    setView(next);
    setMenuOpen(false);
  };

  const showAgyWarning = statusInfo && !orchestratorOffline && !statusInfo.agyIsolation?.isVerified;

  const brand = (
    <>
      <span className="brand-mark" aria-hidden="true"><i className="agent-dot claude" /><i className="agent-dot antigravity" /></span>
      <span>Agent Orchestrator</span>
    </>
  );
  const activeTotal = statusInfo && !orchestratorOffline ? statusInfo.stats.activeCount + statusInfo.stats.pendingCount : 0;
  const navigation = (
    <>
      <button type="button" className="btn primary nav-new" onClick={() => openNew()}><Plus size={17} />New request</button>
      <nav className="nav" aria-label="Navigation">
        {NAV.map(({ id, label, Icon }) => (
          <button key={id} type="button" className={`nav-item ${view === id ? 'active' : ''}`} aria-current={view === id ? 'page' : undefined} onClick={() => navTo(id)}>
            <Icon size={18} /><span>{label}</span>
            {id === 'activity' && activeTotal > 0 && <span className="nav-count">{activeTotal}</span>}
          </button>
        ))}
        <button type="button" className="nav-item" onClick={() => { setMenuOpen(false); setPaletteQuery(''); setPaletteIndex(0); setPaletteOpen(true); }}>
          <Search size={18} /><span>Search</span><kbd>Ctrl K</kbd>
        </button>
      </nav>
      <button type="button" className="usage-box" onClick={() => navTo('consum')} title="Open Usage">
        <span className="usage-box-title">Limits used</span>
        <UsageMini agent="claude" label="Claude" limits={statusInfo?.rateLimits?.claude} nowMs={nowMs} />
        <UsageMini agent="antigravity" label="Antigravity" limits={statusInfo?.rateLimits?.antigravity} nowMs={nowMs} />
      </button>
      <div className="side-foot">
        <span className="conn-status" aria-live="polite">
          <span className={`conn-dot ${orchestratorOffline ? 'off' : sseState === 'open' ? 'ok' : ''}`} />
          {orchestratorOffline ? 'Stopped' : sseState === 'open' ? 'Connected' : 'Reconnecting'}
        </span>
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => { const next: Theme = theme === 'dark' ? 'light' : 'dark'; applyTheme(next); setTheme(next); }}
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}{theme === 'dark' ? 'Light' : 'Dark'}
        </button>
      </div>
    </>
  );

  return (
    <div className="app">
      <div className="titlebar" aria-hidden="true" />
      <aside className="sidebar">
        <div className="brand">{brand}</div>
        {navigation}
      </aside>
      <header className="topbar">
        <div className="brand">{brand}</div>
        <button type="button" className="btn ghost" onClick={() => setMenuOpen((o) => !o)} aria-label="Menu" aria-expanded={menuOpen}>
          {menuOpen ? <X size={20} /> : <Menu size={20} />}
        </button>
      </header>
      {menuOpen && <div className="mobile-menu">{navigation}</div>}

      <div className="content">
      {orchestratorOffline && (
        <div className="banner" role="alert">
          <div className="banner-left">
            <AlertTriangle size={15} />
            <span>The orchestrator is not running. Restart it from the icon next to the clock or with <code>start.cmd</code>.</span>
          </div>
          <button type="button" className="btn sm" onClick={() => void loadData()}>
            <RefreshCw size={13} /><span>Try again</span>
          </button>
        </div>
      )}

      {showAgyWarning && (
        <div className="banner warn-banner" role="alert">
          <div className="banner-left">
            <ShieldAlert size={15} />
            <span>
              <strong>agy {statusInfo.agyIsolation.currentVersion || '?'}</strong> has not passed the isolation test
              (last tested version: {statusInfo.agyIsolation.verifiedVersion || 'none'}). Requests to Antigravity are blocked.
            </span>
          </div>
          <button type="button" className="btn sm" onClick={() => void handleVerifyIsolation()} disabled={verifyingIso}>
            {verifyingIso ? 'Testing...' : 'Run isolation test'}
          </button>
        </div>
      )}

      {!orchestratorOffline && apiError && (
        <div className="banner" role="alert">
          <div className="banner-left"><AlertCircle size={15} /><span>{apiError}</span></div>
          <button type="button" className="btn sm" onClick={() => void loadData()}>Reload</button>
        </div>
      )}

      {view === 'activity' && (
        <div className={`workspace ${selectedJob ? 'has-detail' : ''}`}>
          <main className="list-pane">
            <div className="list-header">
              <h1>Activity</h1>
              <div className="list-meta">
                {loading
                  ? 'Loading...'
                  : statusInfo && !orchestratorOffline
                  ? activeTotal > 0 ? `${statusInfo.stats.activeCount} running · ${statusInfo.stats.pendingCount} waiting` : 'No requests running'
                  : plural(jobs.length, 'request', 'requests')}
              </div>
            </div>

            <div className="toolbar">
              <div className="search-wrap">
                <Search size={17} className="search-icon" />
                <input
                  type="text"
                  className="search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search claims, questions, files..."
                  aria-label="Search"
                />
              </div>
              <select className="filter-select" aria-label="Agent" value={filterAgent} onChange={(e) => setFilterAgent(e.target.value)}>
                <option value="">Agent: all</option>
                <option value="claude">Claude</option>
                <option value="antigravity">Antigravity</option>
              </select>
              <select className="filter-select" aria-label="Type" value={filterType} onChange={(e) => setFilterType(e.target.value)}>
                <option value="">Type: all</option>
                <option value="cross_verify">Check</option>
                <option value="ask">Question</option>
                <option value="image">Image</option>
              </select>
              <select className="filter-select" aria-label="Verdict" value={filterVerdict} onChange={(e) => setFilterVerdict(e.target.value)}>
                <option value="">Verdict: all</option>
                <option value="PASS">Confirmed</option>
                <option value="ISSUES">Problems found</option>
                <option value="INCONCLUSIVE">Inconclusive</option>
              </select>
            </div>

            {loading ? (
              <div className="skeleton-list" aria-label="Loading">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="skeleton-row">
                    <div className="skeleton-bar" style={{ width: '48%' }} />
                    <div className="skeleton-bar" style={{ width: '16%' }} />
                    <div className="skeleton-bar" style={{ width: '12%' }} />
                    <div className="skeleton-bar" style={{ width: '8%', marginLeft: 'auto' }} />
                  </div>
                ))}
              </div>
            ) : filteredJobs.length === 0 ? (
              hasFilters ? (
                <div className="empty-state">
                  <h2>Nothing matches the active filters</h2>
                  <p>Change the search or reset the filters.</p>
                  <button type="button" className="btn" onClick={() => { setSearchQuery(''); setFilterAgent(''); setFilterType(''); setFilterVerdict(''); }}>
                    Reset filters
                  </button>
                </div>
              ) : (
                <div className="empty-state">
                  <h2>Two agents that check each other&rsquo;s work</h2>
                  <p>Send files or diffs for an independent check between Claude and Antigravity, or ask a question.</p>
                  <div className="example-list">
                    <button
                      type="button"
                      className="example-btn"
                      onClick={() => openNew({
                        type: 'cross_verify', target: 'claude',
                        cwd: statusInfo?.recentCwds?.[0] || '', filesText: 'bad.js',
                        promptText: 'The avg function returns the arithmetic mean of a non-empty array of numbers.',
                      })}
                    >
                      <span>Check that the avg function calculates the mean correctly</span>
                      <span>Check</span>
                    </button>
                    <button
                      type="button"
                      className="example-btn"
                      onClick={() => openNew({
                        type: 'ask', target: 'antigravity',
                        promptText: 'Briefly compare the advantages of SQLite WAL over JSONL for a local request history.',
                      })}
                    >
                      <span>Compare SQLite WAL with JSONL for a local history</span>
                      <span>Question</span>
                    </button>
                  </div>
                </div>
              )
            ) : (
              <>
                {activeJobs.length > 0 && (
                  <section className="group">
                    <div className="group-label"><span>In progress</span><span>{activeJobs.length}</span></div>
                    <div className="row-list">{activeJobs.map(renderRow)}</div>
                  </section>
                )}
                {historyGroups.map(([label, list]) => (
                  <section key={label} className="group">
                    <div className="group-label"><span>{label}</span><span>{list.length}</span></div>
                    <div className="row-list">{list.map(renderRow)}</div>
                  </section>
                ))}
              </>
            )}
          </main>

          {selectedJob && (
            <DetailPanel
              key={selectedJob.id}
              job={selectedJob}
              onClose={() => setSelectedJobId(null)}
              onCancel={(id) => void handleCancel(id)}
              onRerun={handleRerun}
              onDelete={deleteJob}
            />
          )}
        </div>
      )}

      {view === 'new' && (
        <NewRequestView
          key={formKey}
          statusInfo={statusInfo}
          nowMs={nowMs}
          initialType={formInit.type}
          initialTarget={formInit.target}
          initialModel={formInit.model}
          initialCwd={formInit.cwd}
          initialFilesText={formInit.filesText}
          initialDiffText={formInit.diffText}
          initialOriginalRequest={formInit.originalRequest}
          initialPromptText={formInit.promptText}
          initialAspect={formInit.aspect}
          initialFilename={formInit.filename}
          initialNotice={formInit.notice}
          onCreated={(id) => {
            // A filter left on could hide the new request.
            setSearchQuery('');
            setFilterAgent('');
            setFilterType('');
            setFilterVerdict('');
            setSelectedJobId(id);
            setView('activity');
            void loadData();
          }}
          onCancel={() => setView('activity')}
        />
      )}

      {view === 'images' && (
        <ImagesView
          version={imagesVersion}
          onNewImage={() => openNew({ type: 'image' })}
          onRegenerate={(img) => openNew({
            type: 'image',
            target: 'antigravity',
            model: img.model,
            promptText: img.prompt,
            aspect: img.image_meta?.aspect ?? '1:1',
          })}
        />
      )}

      {view === 'settings' && (
        <SettingsView onSettingsSaved={() => void loadData()} />
      )}

      {view === 'consum' && (
        <ConsumView
          version={usageVersion}
          rateLimits={statusInfo?.rateLimits}
          nowMs={nowMs}
          onOpenJob={(id) => void openJob(id)}
          onRefreshUsage={refreshUsage}
        />
      )}

      {paletteOpen && (
        <Modal className="palette" label="Search and quick actions" onClose={closePalette}>
          <input
            autoFocus
            className="palette-input"
            value={paletteQuery}
            onChange={(e) => { setPaletteQuery(e.target.value); setPaletteIndex(0); }}
            onKeyDown={onPaletteKey}
            placeholder="Find a request or choose an action..."
            aria-label="Find a request or choose an action"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={paletteActive >= 0 ? `palette-${paletteActive}` : undefined}
          />
          <div className="palette-list" id="palette-list" role="listbox" aria-label="Results">
            {paletteItems.map((item, i) => (
              <div
                key={item.id}
                id={`palette-${i}`}
                role="option"
                aria-selected={i === paletteActive}
                className="palette-item"
                onMouseMove={() => setPaletteIndex(i)}
                onClick={() => runPaletteItem(i)}
              >
                <span className="palette-label">{item.label}</span>
                <span className="muted">{item.hint}</span>
              </div>
            ))}
            {paletteItems.length === 0 && <div className="palette-empty muted">No results.</div>}
          </div>
        </Modal>
      )}
      </div>
    </div>
  );
}
