import { AlertCircle, RefreshCw } from 'lucide-react';

export function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="error-box load-error" role="alert">
      <span className="load-error-text"><AlertCircle size={17} />{message}</span>
      <button type="button" className="btn sm" onClick={onRetry}><RefreshCw size={13} />Try again</button>
    </div>
  );
}
