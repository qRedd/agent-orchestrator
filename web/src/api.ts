/** Calls the local server and turns every failure into an Error with a readable message. */
export async function api<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<T> {
  const send = () => fetch(path, { credentials: 'same-origin', ...init });
  let res: Response;
  try {
    res = await send();
    if (res.status === 401) {
      await renewSession();
      res = await send();
    }
  } catch (err) {
    if (init.signal?.aborted) throw err; // stopped by the caller, not a failure
    throw Object.assign(new Error('The orchestrator is not responding.'), { offline: true });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP error ${res.status}`), { data });
  if (data === null) throw new Error('Invalid response from the orchestrator.');
  return data as T;
}

/** After a server restart the old session is refused; opening the page address issues a new one. */
let renewal: Promise<unknown> | null = null;
function renewSession(): Promise<unknown> {
  renewal ??= fetch('/', { credentials: 'same-origin', cache: 'no-store' }).finally(() => { renewal = null; });
  return renewal;
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
