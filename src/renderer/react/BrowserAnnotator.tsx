import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, PointerEvent } from 'react';
import type { Attachment, BrowserCapture } from '../types';
import {
  ANNOTATION_PNG_LIMIT,
  annotationFileName,
  annotationPrompt,
  clampPoint,
  containedImageRect,
  dataUrlBytes,
  displayBrowserUrl,
  fitWithin,
  isUsableSelection,
  selectionBetween,
  selectionToImagePixels,
  type Box,
} from './browser-model';

type Props = {
  shot: BrowserCapture;
  onCancel: () => void;
  /** Returns an error to show, or null once the screenshot is in the composer. */
  onAttach: (attachment: Attachment, text: string) => string | null;
};

/** A selection kept as fractions of the screenshot, so it stays put when the panel is resized. */
type Fraction = { x: number; y: number; width: number; height: number };
type NormPoint = { x: number; y: number };
type ToolMode = 'crop' | 'box' | 'arrow';
type AnnotationMark =
  | { kind: 'box'; box: Fraction }
  | { kind: 'arrow'; from: NormPoint; to: NormPoint };

/**
 * Shows a still screenshot of the Browser tab's page in place of the live page, lets the user
 * crop an area or draw highlight boxes and arrows with a note, then hands the image to the composer.
 */
export function BrowserAnnotator({ shot, onCancel, onAttach }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const note = useRef<HTMLInputElement>(null);
  const arrowMarkerId = useId();
  const drag = useRef<{ pointerId: number; tool: ToolMode; start: { x: number; y: number } } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [tool, setTool] = useState<ToolMode>('crop');
  const [selection, setSelection] = useState<Fraction | null>(null);
  const [marks, setMarks] = useState<AnnotationMark[]>([]);
  const [draftMark, setDraftMark] = useState<AnnotationMark | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    note.current?.focus();
    return () => observer.disconnect();
  }, []);

  const shown = containedImageRect(size, shot);
  const selectionBox: Box | null = selection && shown.width > 0
    ? { x: shown.x + selection.x * shown.width, y: shown.y + selection.y * shown.height, width: selection.width * shown.width, height: selection.height * shown.height }
    : null;
  const region = isUsableSelection(selectionBox);
  const cropPixels = selectionToImagePixels(selectionBox, shown, shot);

  const pointAt = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return clampPoint({ x: event.clientX - rect.left, y: event.clientY - rect.top }, shown);
  };

  const toNormPoint = (point: { x: number; y: number }): NormPoint => ({
    x: (point.x - shown.x) / shown.width,
    y: (point.y - shown.y) / shown.height,
  });

  const toFraction = (box: Box): Fraction => ({
    x: (box.x - shown.x) / shown.width,
    y: (box.y - shown.y) / shown.height,
    width: box.width / shown.width,
    height: box.height / shown.height,
  });

  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || busy || shown.width <= 0) return;
    event.preventDefault();
    const start = pointAt(event);
    drag.current = { pointerId: event.pointerId, tool, start };
    if (tool === 'crop') setSelection(toFraction({ ...start, width: 0, height: 0 }));
    else if (tool === 'box') setDraftMark({ kind: 'box', box: toFraction({ ...start, width: 0, height: 0 }) });
    else setDraftMark({ kind: 'arrow', from: toNormPoint(start), to: toNormPoint(start) });
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
  };

  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const end = pointAt(event);
    if (current.tool === 'crop') setSelection(toFraction(selectionBetween(current.start, end)));
    else if (current.tool === 'box') setDraftMark({ kind: 'box', box: toFraction(selectionBetween(current.start, end)) });
    else setDraftMark({ kind: 'arrow', from: toNormPoint(current.start), to: toNormPoint(end) });
  };

  const pointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
    const end = pointAt(event);
    if (current.tool === 'crop') {
      const box = selectionBetween(current.start, end);
      // A click without a drag clears the selection, so the whole page is attached.
      setSelection(isUsableSelection(box) ? toFraction(box) : null);
    } else if (current.tool === 'box') {
      const box = selectionBetween(current.start, end);
      setDraftMark(null);
      if (isUsableSelection(box)) setMarks((prev) => [...prev, { kind: 'box', box: toFraction(box) }]);
    } else {
      const dist = Math.hypot(end.x - current.start.x, end.y - current.start.y);
      setDraftMark(null);
      if (dist >= 8) setMarks((prev) => [...prev, { kind: 'arrow', from: toNormPoint(current.start), to: toNormPoint(end) }]);
    }
    note.current?.focus();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const image = await cropScreenshot(shot.dataUrl, cropPixels, marks);
      const attachment: Attachment = {
        name: annotationFileName(shot.url, new Date(), image.extension),
        mime: image.mime,
        size: dataUrlBytes(image.dataUrl),
        dataUrl: image.dataUrl,
      };
      const failure = onAttach(attachment, annotationPrompt(text, shot.url, Boolean(cropPixels)));
      if (failure) setError(failure);
    } catch {
      setError('The screenshot could not be prepared. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (marks.length) setMarks((prev) => prev.slice(0, -1));
    else if (selection) setSelection(null);
    else onCancel();
  };

  const undoLast = () => {
    if (marks.length) setMarks((prev) => prev.slice(0, -1));
    else if (selection) setSelection(null);
  };

  const clearAll = () => {
    setMarks([]);
    setDraftMark(null);
    setSelection(null);
  };

  const where = displayBrowserUrl(shot.url);
  const allMarks = draftMark ? [...marks, draftMark] : marks;
  const hasEdits = Boolean(region || marks.length);

  return (
    <div className="browser-annotate" onKeyDown={keyDown}>
      <div className="browser-annotator-toolbar" role="toolbar" aria-label="Annotation tools">
        <button
          type="button"
          className={`browser-annotator-tool${tool === 'crop' ? ' active' : ''}`}
          aria-pressed={tool === 'crop'}
          onClick={() => setTool('crop')}
        >
          Crop area
        </button>
        <button
          type="button"
          className={`browser-annotator-tool${tool === 'box' ? ' active' : ''}`}
          aria-pressed={tool === 'box'}
          onClick={() => setTool('box')}
        >
          Highlight box
        </button>
        <button
          type="button"
          className={`browser-annotator-tool${tool === 'arrow' ? ' active' : ''}`}
          aria-pressed={tool === 'arrow'}
          onClick={() => setTool('arrow')}
        >
          Arrow
        </button>
        <button type="button" className="browser-annotator-tool" disabled={!hasEdits} onClick={undoLast}>
          Undo
        </button>
        <button type="button" className="browser-annotator-tool" disabled={!hasEdits} onClick={clearAll}>
          Clear
        </button>
        <span className="browser-annotator-dims" title="Output dimensions before upload scaling">
          {cropPixels ? `${cropPixels.width} × ${cropPixels.height}` : `Full ${shot.width} × ${shot.height}`}
        </span>
      </div>
      <div
        ref={stage}
        className="browser-annotate-stage"
        aria-label={`Screenshot of ${where || 'the page'}. Drag to crop or draw annotations.`}
        role="img"
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerEnd}
        onPointerCancel={pointerEnd}
      >
        <img src={shot.dataUrl} alt="" draggable={false} />
        {selectionBox && selectionBox.width > 0 && selectionBox.height > 0 && (
          <div
            className="browser-annotate-selection"
            style={{ left: selectionBox.x, top: selectionBox.y, width: selectionBox.width, height: selectionBox.height }}
          />
        )}
        {allMarks.length > 0 && shown.width > 0 && (
          <svg className="browser-annotate-overlay" viewBox={`0 0 ${size.width} ${size.height}`} aria-hidden="true">
            <defs>
              <marker id={arrowMarkerId} viewBox="0 0 10 10" refX="7.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#f97316" />
              </marker>
            </defs>
            {allMarks.map((mark, index) => {
              if (mark.kind === 'box') {
                return (
                  <rect
                    key={index}
                    x={shown.x + mark.box.x * shown.width}
                    y={shown.y + mark.box.y * shown.height}
                    width={mark.box.width * shown.width}
                    height={mark.box.height * shown.height}
                    fill="rgba(249, 115, 22, 0.14)"
                    stroke="#f97316"
                    strokeWidth={2}
                    rx={4}
                  />
                );
              }
              return (
                <line
                  key={index}
                  x1={shown.x + mark.from.x * shown.width}
                  y1={shown.y + mark.from.y * shown.height}
                  x2={shown.x + mark.to.x * shown.width}
                  y2={shown.y + mark.to.y * shown.height}
                  stroke="#f97316"
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  markerEnd={`url(#${arrowMarkerId})`}
                />
              );
            })}
          </svg>
        )}
      </div>
      <form className="browser-annotate-bar" onSubmit={(event) => void submit(event)}>
        <p className="browser-annotate-hint">
          {tool === 'crop'
            ? (region ? 'The cropped area will be attached.' : 'Drag over the page to crop an area, or attach the whole page.')
            : tool === 'box'
              ? 'Drag to draw orange highlight boxes over parts of the UI.'
              : 'Drag to point an arrow toward the element you want to discuss.'}
        </p>
        <div className="browser-annotate-row">
          <input
            ref={note}
            type="text"
            value={text}
            maxLength={2000}
            placeholder="Add a note (optional)"
            aria-label="Note for the screenshot"
            onChange={(event) => setText(event.target.value)}
          />
          <button type="button" className="browser-annotate-cancel" onClick={onCancel}>Cancel</button>
          <button type="submit" className="browser-annotate-attach" disabled={busy}>
            {busy ? 'Attaching…' : region ? 'Attach selection' : 'Attach page'}
          </button>
        </div>
        {error && <p className="browser-annotate-error" role="alert">{error}</p>}
      </form>
    </div>
  );
}

/** Crops the screenshot to `pixels` (or keeps all of it), composites marks, and scales to fit. */
async function cropScreenshot(
  source: string,
  pixels: Box | null,
  marks: readonly AnnotationMark[] = [],
): Promise<{ dataUrl: string; mime: string; extension: 'png' | 'jpg' }> {
  const image = new Image();
  image.src = source;
  await image.decode();
  const area = pixels ?? { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight };
  const output = fitWithin(area.width, area.height);
  if (!output.width || !output.height) throw new Error('Empty screenshot');
  const canvas = document.createElement('canvas');
  canvas.width = output.width;
  canvas.height = output.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas unavailable');
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, area.x, area.y, area.width, area.height, 0, 0, output.width, output.height);

  if (marks.length) {
    const scaleX = output.width / area.width;
    const scaleY = output.height / area.height;
    const mapPoint = (pt: NormPoint) => ({
      x: (pt.x * image.naturalWidth - area.x) * scaleX,
      y: (pt.y * image.naturalHeight - area.y) * scaleY,
    });
    const stroke = '#f97316';
    context.save();
    for (const mark of marks) {
      if (mark.kind === 'box') {
        const x = (mark.box.x * image.naturalWidth - area.x) * scaleX;
        const y = (mark.box.y * image.naturalHeight - area.y) * scaleY;
        const w = mark.box.width * image.naturalWidth * scaleX;
        const h = mark.box.height * image.naturalHeight * scaleY;
        context.fillStyle = 'rgba(249, 115, 22, 0.14)';
        context.fillRect(x, y, w, h);
        context.strokeStyle = stroke;
        context.lineWidth = Math.max(2, Math.round(output.width / 380));
        context.strokeRect(x, y, w, h);
      } else {
        const from = mapPoint(mark.from);
        const to = mapPoint(mark.to);
        const lineW = Math.max(2.5, Math.round(output.width / 320));
        const headLen = Math.max(10, lineW * 4);
        const angle = Math.atan2(to.y - from.y, to.x - from.x);
        context.strokeStyle = stroke;
        context.fillStyle = stroke;
        context.lineWidth = lineW;
        context.lineCap = 'round';
        context.beginPath();
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
        context.stroke();
        context.beginPath();
        context.moveTo(to.x, to.y);
        context.lineTo(to.x - headLen * Math.cos(angle - Math.PI / 6), to.y - headLen * Math.sin(angle - Math.PI / 6));
        context.lineTo(to.x - headLen * Math.cos(angle + Math.PI / 6), to.y - headLen * Math.sin(angle + Math.PI / 6));
        context.closePath();
        context.fill();
      }
    }
    context.restore();
  }

  const png = canvas.toDataURL('image/png');
  if (png.length <= ANNOTATION_PNG_LIMIT) return { dataUrl: png, mime: 'image/png', extension: 'png' };
  // Photos and gradients make large PNGs; JPEG keeps the message small.
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.85), mime: 'image/jpeg', extension: 'jpg' };
}
