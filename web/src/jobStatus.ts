import { AlertCircle, CheckCircle2, Clock, HelpCircle, Loader2, Slash, XCircle, type LucideIcon } from 'lucide-react';
import type { Job } from './types';

export function jobStatus(job: Job): { label: string; tone: 'ok' | 'warn' | 'err' | 'muted'; Icon: LucideIcon; spin?: boolean } {
  if (job.status === 'pending') return { label: 'Waiting', tone: 'warn', Icon: Clock };
  if (job.status === 'running') return { label: 'Running', tone: 'muted', Icon: Loader2, spin: true };
  if (job.status === 'cancelled') return { label: 'Cancelled', tone: 'muted', Icon: Slash };
  if (job.status === 'timeout') return { label: 'Timed out', tone: 'warn', Icon: Clock };
  if (job.status === 'error') return { label: 'Error', tone: 'err', Icon: XCircle };
  const v = job.structured_output?.verdict ?? job.verdict;
  if (v === 'ISSUES') return { label: 'Problems found', tone: 'err', Icon: AlertCircle };
  if (v === 'INCONCLUSIVE') return { label: 'Inconclusive', tone: 'warn', Icon: HelpCircle };
  return { label: v === 'PASS' ? 'Confirmed' : 'Done', tone: 'ok', Icon: CheckCircle2 };
}
