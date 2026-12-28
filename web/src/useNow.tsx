import { useEffect, useState } from 'react';

/** Current time, refreshed at the given interval. Only the component that uses it renders again. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function Elapsed({ since }: { since: string }) {
  const now = useNow(1000);
  return <>{Math.max(0, Math.floor((now - new Date(since).getTime()) / 1000))} s</>;
}
