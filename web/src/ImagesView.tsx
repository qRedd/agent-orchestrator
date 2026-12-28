import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FolderOpen, RotateCcw, Trash2, X } from 'lucide-react';
import { api, errorText } from './api';
import { formatBytes, LOCALE, modelLabel, plural } from './format';
import { LoadError } from './LoadError';
import { Modal } from './Modal';
import { useCopy } from './useCopy';
import type { Job } from './types';

export function ImagesView({
  version,
  onRegenerate,
  onNewImage,
}: {
  version: number;
  onRegenerate: (job: Job) => void;
  onNewImage: () => void;
}) {
  const [images, setImages] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Job | null>(null);
  const [copied, copy] = useCopy();
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<'none' | 'recycle' | 'force'>('none');

  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  /** Quiet: a list already on the screen is replaced without the loading placeholders. */
  const load = async (quiet = false, signal?: AbortSignal) => {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const { images: list } = await api<{ images: Job[] }>('/api/images?limit=100', { signal });
      if (signal?.aborted) return;
      setImages(list);
      // Deleted elsewhere: do not keep showing it.
      setSelected((cur) => (cur && list.some((x) => x.id === cur.id) ? cur : null));
    } catch (err) {
      if (!signal?.aborted) setError(errorText(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  const firstLoad = useRef(true);
  useEffect(() => {
    const ctrl = new AbortController();
    void load(!firstLoad.current, ctrl.signal);
    firstLoad.current = false;
    return () => ctrl.abort();
  }, [version]);

  /** Messages and confirmations belong to one image, so they never carry over to the next one. */
  const select = (job: Job | null) => {
    setSelected(job);
    setConfirmDelete('none');
    setActionMsg(null);
  };

  const openFolder = async (job: Job) => {
    setActionMsg(null);
    await api(`/api/images/${encodeURIComponent(job.id)}/open-folder`, { method: 'POST' }).catch((err) => setActionMsg(errorText(err)));
  };

  const deleteImage = async (job: Job, force: boolean) => {
    setDeleting(true);
    try {
      await api(`/api/jobs/${encodeURIComponent(job.id)}${force ? '?force=true' : ''}`, { method: 'DELETE' });
      setImages((prev) => prev.filter((x) => x.id !== job.id));
      select(null);
    } catch (err) {
      if (!force && (err as { data?: { canForceDelete?: boolean } }).data?.canForceDelete) {
        setConfirmDelete('force');
      } else {
        setActionMsg(errorText(err));
        setConfirmDelete('none');
      }
    } finally {
      setDeleting(false);
    }
  };

  return (
    <main className="gallery-pane">
      <div className="list-header">
        <div>
          <h1>Images</h1>
          <div className="list-meta">{loading ? 'Loading...' : error ? 'Not available' : plural(images.length, 'generated image', 'generated images')}</div>
        </div>
        <button type="button" className="btn primary" onClick={onNewImage}>
          Generate image
        </button>
      </div>

      {error ? (
        <LoadError message={`The images could not be loaded. ${error}`} onRetry={() => void load()} />
      ) : loading ? (
        <div className="gallery-grid" aria-label="Loading">
          {[1, 2, 3].map((i) => (
            <div key={i} className="gallery-card">
              <div className="gallery-thumb-wrap skeleton-bar" />
              <div className="gallery-meta">
                <div className="skeleton-bar" />
              </div>
            </div>
          ))}
        </div>
      ) : images.length === 0 ? (
        <div className="empty-state">
          <h2>No images yet</h2>
          <p>Images generated through Antigravity appear here and are saved on this computer, in the <code>output</code> folder.</p>
          <button type="button" className="btn primary" onClick={onNewImage}>Generate the first image</button>
        </div>
      ) : (
        <div className="gallery-grid">
          {images.map((img) => {
            const m = img.image_meta;
            return (
              <button key={img.id} type="button" className="gallery-card" onClick={() => select(img)}>
                <div className="gallery-thumb-wrap">
                  <img
                    className="gallery-thumb"
                    src={`/api/images/${encodeURIComponent(img.id)}/file`}
                    alt={img.prompt}
                    loading="lazy"
                  />
                </div>
                <div className="gallery-meta">
                  <div className="gallery-prompt">{img.prompt}</div>
                  <div className="gallery-sub">
                    <span className="mono">{m?.width && m?.height ? `${m.width}×${m.height}` : (m?.aspect || '–')}</span>
                    <span>{new Date(img.created_at).toLocaleDateString(LOCALE, { day: '2-digit', month: 'short' })}</span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selected && (
        <Modal className="lightbox" label="Image preview" onClose={() => { if (!deleting) select(null); }}>
          <div className="lightbox-img-wrap">
            <img src={`/api/images/${encodeURIComponent(selected.id)}/file`} alt={selected.prompt} />
          </div>
          <div className="lightbox-side">
            <div className="lightbox-head">
              <strong>Image details</strong>
              <button type="button" className="btn ghost sm" disabled={deleting} onClick={() => select(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div className="lightbox-prompt">{selected.prompt}</div>
            <div className="meta-list muted">
              <span>Model: {selected.image_meta?.origin === 'gemini-web' ? 'Gemini web' : modelLabel(selected.model)}</span>
              <span>
                Size:{' '}
                <span className="mono">
                  {selected.image_meta?.width && selected.image_meta?.height
                    ? `${selected.image_meta.width}×${selected.image_meta.height}`
                    : 'not available'}
                </span>
              </span>
              <span>Format: <span className="mono">{selected.image_meta?.format?.toUpperCase() || '–'}, {formatBytes(selected.image_meta?.bytes)}</span></span>
              <span>Date: {new Date(selected.created_at).toLocaleString(LOCALE)}</span>
              {selected.output_image_path && <span className="mono small">{selected.output_image_path}</span>}
            </div>

            {actionMsg && <div className="error-box" role="alert">{actionMsg}</div>}

            <div className="lightbox-actions">
              <button type="button" className="btn primary" disabled={deleting} onClick={() => { select(null); onRegenerate(selected); }}>
                <RotateCcw size={14} /><span>Generate again</span>
              </button>
              <button type="button" className="btn" disabled={deleting || !selected.output_image_path} onClick={() => copy(selected.output_image_path ?? '')}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                <span>{copied ? 'Copied' : 'Copy path'}</span>
              </button>
              <button type="button" className="btn" disabled={deleting} onClick={() => void openFolder(selected)}>
                <FolderOpen size={14} /><span>Show in folder</span>
              </button>
              {confirmDelete === 'none' ? (
                <button type="button" className="btn danger" onClick={() => { setActionMsg(null); setConfirmDelete('recycle'); }}>
                  <Trash2 size={14} /><span>Delete</span>
                </button>
              ) : (
                <div className="error-box stack" role="alert">
                  <span>
                    {confirmDelete === 'recycle'
                      ? 'Move the file to the Recycle Bin and remove it from the gallery?'
                      : 'It could not be moved to the Recycle Bin. Delete it permanently?'}
                  </span>
                  <div className="actions">
                    <button type="button" className="btn danger sm" disabled={deleting} onClick={() => void deleteImage(selected, confirmDelete === 'force')}>
                      {confirmDelete === 'recycle' ? 'Confirm' : 'Delete permanently'}
                    </button>
                    <button type="button" className="btn sm" disabled={deleting} onClick={() => setConfirmDelete('none')}>Cancel</button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </Modal>
      )}
    </main>
  );
}
