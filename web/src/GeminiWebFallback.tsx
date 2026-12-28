import { useRef, useState } from 'react';
import { Check, ExternalLink, Upload } from 'lucide-react';
import { api, errorText } from './api';
import type { Job } from './types';

/** Google does not allow automated use of Gemini web, so the user generates the image there and brings it back. */
export function GeminiWebFallback({ job }: { job: Job }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const text = `Generate an image, aspect ratio ${job.image_meta?.aspect ?? '1:1'}: ${job.prompt}`;

  const openGemini = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setError('The description could not be copied. You can find it under “Technical details”.');
    }
    window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
  };

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (file.size > 25 * 1024 * 1024) {
      setError('The image is larger than 25 MB.');
      if (fileRef.current) fileRef.current.value = '';
      return;
    }
    setBusy(true);
    try {
      await api(`/api/images/${encodeURIComponent(job.id)}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      // on success the live update replaces this panel with the image
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div>
      <h3 className="section-label">Continue in Gemini web</h3>
      <p className="context-tokens">
        This copies the description and opens Gemini in your browser. Paste it there, save the image, then add it here.
      </p>
      <div className="fallback-actions">
        <button type="button" className="btn primary" onClick={() => void openGemini()}>
          {copied ? <Check size={16} /> : <ExternalLink size={16} />}
          {copied ? 'Description copied' : 'Open Gemini web'}
        </button>
        <button type="button" className="btn" onClick={() => fileRef.current?.click()} disabled={busy}>
          <Upload size={16} />
          {busy ? 'Adding…' : 'Add the image'}
        </button>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void upload(e.target.files?.[0])} />
      </div>
      {error && <p className="field-err" role="alert">{error}</p>}
    </div>
  );
}
