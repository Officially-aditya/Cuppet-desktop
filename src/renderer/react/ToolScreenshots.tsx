import { useEffect, useRef, useState } from 'react';
import { cachedToolImage, loadToolImage } from './attachment-cache';
import { screenshotCaption, type ToolScreenshot } from './tool-screenshots';

type Props = {
  sessionId: string;
  shots: ToolScreenshot[];
  omitted: number;
  onOpenLightbox?: (image: { src: string; name?: string }) => void;
};

/** A single browser result, visible without expanding the tool's arguments and output. */
export function ToolScreenshots({ sessionId, shots, omitted, onOpenLightbox }: Props) {
  if (!shots.length) return null;
  return (
    <div className="tool-screenshots" role="group" aria-label="Screenshots from your Chrome via browserControl">
      {omitted > 0 && <span className="tool-screenshots-note">{omitted} earlier screenshot{omitted === 1 ? '' : 's'} omitted</span>}
      {shots.map((shot) => <ToolScreenshotImage key={shot.key} sessionId={sessionId} shot={shot} onOpenLightbox={onOpenLightbox} />)}
    </div>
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

  const label = `${caption} · Chrome via browserControl`;
  return (
    <button ref={button} type="button" className="tool-screenshot" title={error || label}
      aria-label={`${error ? 'Retry' : 'View'} ${caption.toLowerCase()} screenshot from your Chrome`} onClick={() => void open()}>
      {src ? <img src={src} alt="" loading="lazy" /> :
        <span role={error ? 'alert' : 'status'}>{error ? 'Unavailable · Retry' : 'Loading screenshot…'}</span>}
    </button>
  );
}
