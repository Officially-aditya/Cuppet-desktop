import { useEffect, useRef, useState } from 'react';
import { cachedToolImage, loadToolImage } from './attachment-cache';
import { screenshotCaption, type ToolScreenshot } from './tool-screenshots';

type Props = {
  sessionId: string;
  shots: ToolScreenshot[];
  total: number;
  onOpenLightbox?: (image: { src: string; name?: string }) => void;
};

/** Screenshots the agent took through browserControl in the user's Chrome, shown with the turn that took them. */
export function ToolScreenshots({ sessionId, shots, total, onOpenLightbox }: Props) {
  const [collapsed, setCollapsed] = useState(false);
  if (!shots.length) return null;
  const collapsible = shots.length > 2;
  return (
    <section className="tool-screenshots" aria-label="Screenshots from your Chrome">
      <div className="tool-screenshots-header">
        <span className="tool-screenshots-title">Screenshots from your Chrome</span>
        <span className="tool-screenshots-source">via browserControl</span>
        {collapsible && (
          <button
            type="button"
            className="tool-screenshots-toggle"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((current) => !current)}
          >
            {collapsed ? `Show ${shots.length}` : `Hide (${shots.length})`}
          </button>
        )}
      </div>
      {!collapsed && (
        <>
          <div className="message-image-gallery tool-screenshots-gallery">
            {shots.map((shot) => <ToolScreenshotImage key={shot.key} sessionId={sessionId} shot={shot} onOpenLightbox={onOpenLightbox} />)}
          </div>
          {total > shots.length && (
            <div className="tool-screenshots-note">Showing the latest {shots.length} of {total} screenshots from this turn.</div>
          )}
        </>
      )}
    </section>
  );
}

function ToolScreenshotImage({ sessionId, shot, onOpenLightbox }: { sessionId: string; shot: ToolScreenshot; onOpenLightbox?: Props['onOpenLightbox'] }) {
  const button = useRef<HTMLButtonElement>(null);
  const caption = screenshotCaption(shot.tool);
  const [src, setSrc] = useState(() => cachedToolImage(sessionId, shot.executionId, shot.index)?.dataUrl ?? '');
  const [error, setError] = useState('');

  useEffect(() => {
    let disposed = false;
    const initial = cachedToolImage(sessionId, shot.executionId, shot.index)?.dataUrl ?? '';
    setSrc(initial);
    setError('');
    if (initial) return;
    const load = () => {
      void loadToolImage(sessionId, shot.executionId, shot.index).then((image) => {
        if (!disposed) setSrc(image.dataUrl!);
      }).catch((reason) => { if (!disposed) setError(String(reason?.message ?? reason)); });
    };
    const node = button.current;
    const observer = typeof IntersectionObserver === 'undefined' || !node ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer?.disconnect(); load(); }
    }, { rootMargin: '200px' });
    if (observer && node) observer.observe(node);
    else load();
    return () => { disposed = true; observer?.disconnect(); };
  }, [sessionId, shot.executionId, shot.index]);

  const open = async () => {
    setError('');
    try {
      const image = src || (await loadToolImage(sessionId, shot.executionId, shot.index)).dataUrl!;
      setSrc(image);
      onOpenLightbox?.({ src: image, name: `${caption} · your Chrome` });
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };

  return (
    <figure className="tool-screenshot">
      <button ref={button} type="button" className="message-image-thumb-btn" title={error || `View ${caption.toLowerCase()} screenshot`}
        aria-label={`View ${caption.toLowerCase()} screenshot from your Chrome`} onClick={() => void open()}>
        {src ? <img src={src} alt="" loading="lazy" /> :
          <span className="message-image-placeholder" role={error ? 'alert' : 'status'}>{error ? 'Screenshot unavailable · Click to retry' : 'Loading screenshot…'}</span>}
      </button>
      <figcaption className="tool-screenshot-caption">{caption}</figcaption>
    </figure>
  );
}
