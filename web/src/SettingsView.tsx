import { useEffect, useState } from 'react';
import { Check, CheckCircle2, Copy, FolderOpen, HelpCircle, RefreshCw, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import { api, errorText } from './api';
import { formatBytes, LOCALE, modelLabel } from './format';
import { LoadError } from './LoadError';
import { useCopy } from './useCopy';
import type { AgyIsolationState, SavedSettings } from './types';

interface AgentState {
  found: boolean;
  path: string | null;
  version: string | null;
  authenticated: boolean | null;
  authMethod?: string | null;
  loginCommand: string | null;
  checkedAt: string;
  apiKeyFound?: boolean;
}

interface AgentsStatus {
  claude: AgentState;
  antigravity: AgentState;
  agyIsolation: AgyIsolationState;
  mcpRegistrations: { claude: boolean; antigravity: boolean };
  storage: { dataBytes: number; outputBytes: number; totalBytes: number };
}

function CopyCmd({ cmd }: { cmd: string }) {
  const [copied, copy] = useCopy();
  return (
    <button
      type="button"
      className="btn sm"
      onClick={() => copy(cmd)}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      <span>{copied ? 'Copied' : 'Copy command'}</span>
    </button>
  );
}

export function SettingsView({
  onSettingsSaved,
}: {
  onSettingsSaved: () => void;
}) {
  const [agents, setAgents] = useState<AgentsStatus | null>(null);
  const [settings, setSettings] = useState<SavedSettings | null>(null);
  const [models, setModels] = useState<{ claude: string[]; antigravity: string[] }>({ claude: ['sonnet', 'opus'], antigravity: ['gemini-4-neon-high'] });
  const [loading, setLoading] = useState(true);
  const [testingAgent, setTestingAgent] = useState<'claude' | 'antigravity' | null>(null);
  const [verifyingIso, setVerifyingIso] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; error: string } | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadAll = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [a, s] = await Promise.all([
        api<AgentsStatus>('/api/agents/status'),
        api<{ settings: SavedSettings; models: typeof models }>('/api/settings'),
      ]);
      setAgents(a);
      setSettings(s.settings);
      setModels(s.models);
    } catch (err) {
      setLoadError(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadAll(); }, []);

  const testAgent = async (agent: 'claude' | 'antigravity') => {
    setTestingAgent(agent);
    setActionError(null);
    try {
      const d = await api<{ status: AgentState }>(`/api/agents/${agent}/test`, { method: 'POST' });
      setAgents((prev) => (prev ? { ...prev, [agent]: d.status } : prev));
      onSettingsSaved();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setTestingAgent(null);
    }
  };

  const retestIsolation = async () => {
    setVerifyingIso(true);
    setActionError(null);
    const show = (state: AgyIsolationState | undefined) => {
      if (state) setAgents((prev) => (prev ? { ...prev, agyIsolation: state } : prev));
      onSettingsSaved();
    };
    try {
      show((await api<{ agyIsolation: AgyIsolationState }>('/api/agy/verify-isolation', { method: 'POST' })).agyIsolation);
    } catch (err) {
      setActionError(errorText(err));
      show((err as { data?: { agyIsolation?: AgyIsolationState } }).data?.agyIsolation);
    } finally {
      setVerifyingIso(false);
    }
  };

  const applySettings = async (path: string, init: RequestInit, message: string) => {
    setFieldError(null);
    setSaveMsg(null);
    setSaving(true);
    try {
      setSettings((await api<{ settings: SavedSettings }>(path, init)).settings);
      setSaveMsg(message);
      onSettingsSaved();
    } catch (err) {
      setFieldError({ field: (err as { data?: { field?: string } }).data?.field || 'global', error: errorText(err) });
    } finally {
      setSaving(false);
    }
  };

  const saveSettings = (ev: React.FormEvent) => {
    ev.preventDefault();
    return applySettings('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    }, 'Settings saved and applied.');
  };

  const resetDefaults = () => applySettings('/api/settings/reset', { method: 'POST' }, 'Settings are back to their defaults.');

  const openFolder = (which: 'data' | 'output') => {
    setActionError(null);
    return api('/api/data/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ which }),
    }).catch((err) => setActionError(errorText(err)));
  };

  if (loadError) {
    return (
      <main className="consum-pane">
        <div className="list-header"><h1>Settings and status</h1></div>
        <LoadError message={`The settings could not be loaded. ${loadError}`} onRetry={() => void loadAll()} />
      </main>
    );
  }

  if (loading || !agents || !settings) {
    return (
      <main className="consum-pane">
        <div className="list-header"><h1>Settings and status</h1></div>
        <div className="skeleton-list">
          {[1, 2, 3].map((i) => (
            <div key={i} className="skeleton-row">
              <div className="skeleton-bar" style={{ width: '60%' }} />
            </div>
          ))}
        </div>
      </main>
    );
  }

  return (
    <main className="consum-pane">
      <div className="list-header">
        <h1>Settings and status</h1>
      </div>
      {actionError && <div className="error-box spaced" role="alert">{actionError}</div>}

      <div className="consum-grid">
        {(['claude', 'antigravity'] as const).map((agent) => {
          const st = agents[agent];
          const label = agent === 'claude' ? 'Claude Code' : 'Antigravity';
          return (
            <section key={agent} className="consum-card">
              <div className="consum-card-head">
                <div className="actions">
                  <span className={`agent-dot ${agent}`} />
                  <strong>{label}</strong>
                </div>
                <button type="button" className="btn sm" onClick={() => void testAgent(agent)} disabled={testingAgent === agent}>
                  <RefreshCw size={13} className={testingAgent === agent ? 'spin' : ''} />
                  <span>Test connection</span>
                </button>
              </div>
              <div className="meta-list">
                <span className="icon-line">
                  {st.found ? <CheckCircle2 size={17} className="tone-ok" /> : <XCircle size={17} className="tone-err" />}
                  {st.found ? `Found, version ${st.version?.replace(/\s*\(.*\)$/, '') || 'unknown'}` : 'Not found'}
                </span>
                <span className="icon-line">
                  {st.authenticated ? <CheckCircle2 size={17} className="tone-ok" /> : st.authenticated === null ? <HelpCircle size={17} className="tone-warn" /> : <XCircle size={17} className="tone-err" />}
                  {st.authenticated ? 'Signed in' : st.authenticated === null ? 'Sign-in not confirmed: check your internet connection or sign in again' : 'Not signed in'}
                </span>
                {st.path && <span className="mono muted small">{st.path}</span>}
                <span className="muted small">
                  Checked: {new Date(st.checkedAt).toLocaleTimeString(LOCALE)}
                </span>
                {!st.authenticated && st.loginCommand && (
                  <div className="meta-list">
                    <code className="inline-code">{st.loginCommand}</code>
                    <CopyCmd cmd={st.loginCommand} />
                  </div>
                )}
                {agent === 'antigravity' && (
                  <div className="isolation-row">
                    <span className="icon-line">
                      {agents.agyIsolation.isVerified ? <ShieldCheck size={17} className="tone-ok" /> : <ShieldAlert size={17} className="tone-warn" />}
                      {agents.agyIsolation.isVerified
                        ? `Isolation confirmed (${agents.agyIsolation.verifiedVersion})`
                        : `Isolation not confirmed (${agents.agyIsolation.currentVersion || '?'})`}
                    </span>
                    <button type="button" className="btn sm" onClick={() => void retestIsolation()} disabled={verifyingIso}>
                      {verifyingIso ? 'Testing...' : 'Test isolation'}
                    </button>
                  </div>
                )}
              </div>
            </section>
          );
        })}
      </div>

      <section className="consum-card spaced-top">
        <div className="consum-card-head">
          <strong>Models and limits</strong>
        </div>
        <form className="form-grid" noValidate onSubmit={(e) => void saveSettings(e)}>
          <div className="field">
            <label htmlFor="s-claude-auth">Claude: sign-in and billing</label>
            <select id="s-claude-auth" value={settings.claudeAuth} onChange={(e) => setSettings({ ...settings, claudeAuth: e.target.value as SavedSettings['claudeAuth'] })}>
              <option value="account">Claude Code sign-in (subscription or Console account)</option>
              <option value="apiKey">API key from ANTHROPIC_API_KEY (paid per use)</option>
            </select>
            {settings.claudeAuth === 'apiKey' && (
              agents.claude.apiKeyFound
                ? <span className="field-hint">The key was found, but not tested. Every Claude request is billed to it. The key is never saved or shown here.</span>
                : <span className="field-err">ANTHROPIC_API_KEY is not set. Set it in the Windows environment variables, then quit the app and open it again. Until then, Claude requests fail.</span>
            )}
          </div>

          <div className="row-2">
            <div className="field">
              <label htmlFor="s-cv-claude">Claude: check</label>
              <select id="s-cv-claude" value={settings.claudeVerifyModel} onChange={(e) => setSettings({ ...settings, claudeVerifyModel: e.target.value })}>
                {['auto', ...models.claude].map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="s-ask-claude">Claude: question</label>
              <select id="s-ask-claude" value={settings.claudeAskModel} onChange={(e) => setSettings({ ...settings, claudeAskModel: e.target.value })}>
                {['auto', ...models.claude].map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
              </select>
            </div>
          </div>

          <div className="row-2">
            <div className="field">
              <label htmlFor="s-cv-agy">Antigravity: check</label>
              <select id="s-cv-agy" value={settings.agyVerifyModel} onChange={(e) => setSettings({ ...settings, agyVerifyModel: e.target.value })}>
                {['auto', ...models.antigravity].map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="s-ask-agy">Antigravity: question</label>
              <select id="s-ask-agy" value={settings.agyAskModel} onChange={(e) => setSettings({ ...settings, agyAskModel: e.target.value })}>
                {['auto', ...models.antigravity].map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
              </select>
            </div>
          </div>

          <div className="row-2">
            <div className="field">
              <label htmlFor="s-img-agy">Antigravity: image</label>
              <select id="s-img-agy" value={settings.agyImageModel} onChange={(e) => setSettings({ ...settings, agyImageModel: e.target.value })}>
                {models.antigravity.map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="s-conc">Requests at the same time (1–4)</label>
              <input
                id="s-conc"
                type="number"
                value={settings.maxConcurrency || ''}
                onChange={(e) => setSettings({ ...settings, maxConcurrency: Number(e.target.value) })}
              />
              {fieldError?.field === 'maxConcurrency' && <span className="field-err">{fieldError.error}</span>}
            </div>
          </div>

          <div className="field narrow">
            <label htmlFor="s-timeout">Time limit (10–1800 seconds)</label>
            <input
              id="s-timeout"
              type="number"
              value={settings.timeoutSec || ''}
              onChange={(e) => setSettings({ ...settings, timeoutSec: Number(e.target.value) })}
            />
            {fieldError?.field === 'timeoutSec' && <span className="field-err">{fieldError.error}</span>}
          </div>

          {fieldError && fieldError.field !== 'maxConcurrency' && fieldError.field !== 'timeoutSec' && <div className="error-box">{fieldError.error}</div>}
          {saveMsg && <div className="tone-ok small" role="status">{saveMsg}</div>}

          <div className="actions">
            <button type="submit" className="btn primary" disabled={saving}>Save</button>
            <button type="button" className="btn" onClick={() => void resetDefaults()} disabled={saving}>Reset to defaults</button>
          </div>
        </form>
      </section>

      <div className="consum-grid spaced-top">
        <section className="consum-card">
          <div className="consum-card-head"><strong>Connected apps</strong></div>
          <div className="meta-list">
            <span className="icon-line">
              {agents.mcpRegistrations.claude ? <CheckCircle2 size={17} className="tone-ok" /> : <XCircle size={17} className="tone-err" />}
              Claude Code: {agents.mcpRegistrations.claude ? 'registered' : 'not registered'}
            </span>
            <span className="icon-line">
              {agents.mcpRegistrations.antigravity ? <CheckCircle2 size={17} className="tone-ok" /> : <XCircle size={17} className="tone-err" />}
              Antigravity: {agents.mcpRegistrations.antigravity ? 'registered' : 'not registered'}
            </span>
          </div>
        </section>

        <section className="consum-card">
          <div className="consum-card-head"><strong>Local data</strong></div>
          <div className="meta-list">
            <span>History: <span className="mono">{formatBytes(agents.storage.dataBytes)}</span></span>
            <span>Images: <span className="mono">{formatBytes(agents.storage.outputBytes)}</span></span>
            <div className="actions">
              <button type="button" className="btn sm" onClick={() => void openFolder('data')}>
                <FolderOpen size={13} /><span>Open history folder</span>
              </button>
              <button type="button" className="btn sm" onClick={() => void openFolder('output')}>
                <FolderOpen size={13} /><span>Open images folder</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
