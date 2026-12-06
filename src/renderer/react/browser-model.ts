import type { BrowserPaneState } from '../types';

/** Where each project's last page is kept, so the Browser tab reopens it. */
export const BROWSER_URL_PREFIX = 'cuppet.desktop.browser-url.';

/**
 * Elements that can cover the Browser tab. The page is a native view drawn above the whole
 * renderer, so it is hidden while one of these overlaps it; otherwise it would hide the dialog.
 */
export const BROWSER_OVERLAY_SELECTOR = [
  '.modal-backdrop',
  '.diff-modal-dialog',
  '.sidebar-rename-backdrop',
  '.sidebar-delete-backdrop',
  '.chat-dropzone-overlay',
  '.nav-context-menu',
  '.react-context-menu',
  '.chat-selection-menu',
  '.chat-link-preview',
  '.session-title-tooltip',
  '.toast',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  'dialog[open]',
].join(', ');

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

export function emptyBrowserState(projectId: string): BrowserPaneState {
  return { projectId, url: '', title: '', loading: false, canGoBack: false, canGoForward: false, secure: false, error: null };
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** True while something drawn by the renderer covers the viewport, or the panel is being resized. */
export function browserViewObscured(viewport: Element): boolean {
  const doc = viewport.ownerDocument;
  // While resizing, the page would swallow the pointer as soon as it crosses the page.
  if (doc.body?.classList.contains('workspace-panel-resizing')) return true;
  const rect = viewport.getBoundingClientRect();
  for (const overlay of Array.from(doc.querySelectorAll(BROWSER_OVERLAY_SELECTOR))) {
    if (viewport.contains(overlay) || overlay.contains(viewport)) continue;
    if (rectsOverlap(rect, overlay.getBoundingClientRect())) return true;
  }
  return false;
}

/** The address as shown in the address bar: `http://localhost:3000/` reads as `localhost:3000`. */
export function displayBrowserUrl(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return value;
    const path = url.pathname === '/' && !url.search && !url.hash ? '' : url.pathname + url.search + url.hash;
    const scheme = url.protocol === 'https:' ? '' : 'http://';
    // Plain http is spelled out for other machines so it is clear the page is not encrypted.
    const local = url.protocol === 'http:' && isLocalHostname(url.hostname);
    return (local ? '' : scheme) + url.host + path;
  } catch {
    return value;
  }
}

function isLocalHostname(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Longest edge, in pixels, of a screenshot attached to chat. Larger selections are scaled down. */
export const ANNOTATION_MAX_EDGE = 1600;
/** Selections narrower or shorter than this, in CSS pixels, count as a click and attach the whole page. */
export const ANNOTATION_MIN_SELECTION = 6;
/** Above this many data URL characters a PNG is re-encoded as JPEG to keep the message small. */
export const ANNOTATION_PNG_LIMIT = 3 * 1024 * 1024;

export type Box = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };
type Size = { width: number; height: number };

/** Where an image drawn with `object-fit: contain` sits inside its box. */
export function containedImageRect(box: Size, image: Size): Box {
  if (!(box.width > 0 && box.height > 0 && image.width > 0 && image.height > 0)) return { x: 0, y: 0, width: 0, height: 0 };
  const scale = Math.min(box.width / image.width, box.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  return { x: (box.width - width) / 2, y: (box.height - height) / 2, width, height };
}

/** Keeps a point inside a rectangle. */
export function clampPoint(point: Point, area: Box): Point {
  return {
    x: Math.min(area.x + area.width, Math.max(area.x, point.x)),
    y: Math.min(area.y + area.height, Math.max(area.y, point.y)),
  };
}

/** The rectangle between two corners, whichever way the pointer was dragged. */
export function selectionBetween(start: Point, end: Point): Box {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
}

export function isUsableSelection(selection: Box | null): selection is Box {
  return Boolean(selection && selection.width >= ANNOTATION_MIN_SELECTION && selection.height >= ANNOTATION_MIN_SELECTION);
}

/**
 * Converts a selection drawn over the displayed screenshot into whole pixels of the screenshot.
 * `shown` is where the screenshot is drawn, in the same coordinates as the selection.
 * Returns null for a missing or too-small selection, which means the whole page.
 */
export function selectionToImagePixels(selection: Box | null, shown: Box, image: Size): Box | null {
  if (!isUsableSelection(selection) || !(shown.width > 0 && shown.height > 0 && image.width > 0 && image.height > 0)) return null;
  const sx = image.width / shown.width;
  const sy = image.height / shown.height;
  const left = Math.max(0, Math.floor((selection.x - shown.x) * sx));
  const top = Math.max(0, Math.floor((selection.y - shown.y) * sy));
  const right = Math.min(image.width, Math.ceil((selection.x + selection.width - shown.x) * sx));
  const bottom = Math.min(image.height, Math.ceil((selection.y + selection.height - shown.y) * sy));
  if (right - left < 1 || bottom - top < 1) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The size that fits within `maxEdge` on both sides, keeping the aspect ratio and never enlarging. */
export function fitWithin(width: number, height: number, maxEdge = ANNOTATION_MAX_EDGE): Size {
  if (!(width > 0 && height > 0)) return { width: 0, height: 0 };
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** A file name such as `localhost-3000-2026-11-25-143012.png`, unique per second. */
export function annotationFileName(url: string, at: Date, extension: 'png' | 'jpg' = 'png'): string {
  let host = 'page';
  try { host = new URL(url).host || host; } catch {}
  const slug = host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'page';
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `${slug}-${stamp}.${extension}`;
}

/** The text added to the message with a screenshot: the note, and which page it shows. Empty without a note. */
export function annotationPrompt(note: string, url: string, region: boolean): string {
  const text = note.trim();
  if (!text) return '';
  const where = displayBrowserUrl(url);
  if (!where) return text;
  return `About the attached screenshot of ${region ? 'part of ' : ''}${where}: ${text}`;
}

/** Approximate bytes encoded in a base64 data URL. */
export function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  const data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function readBrowserUrl(projectId: string): string {
  try {
    const value = localStorage.getItem(BROWSER_URL_PREFIX + projectId) ?? '';
    return /^https?:\/\//i.test(value) ? value : '';
  } catch {
    return '';
  }
}

export function writeBrowserUrl(projectId: string, url: string): void {
  try {
    if (/^https?:\/\//i.test(url)) localStorage.setItem(BROWSER_URL_PREFIX + projectId, url);
    else localStorage.removeItem(BROWSER_URL_PREFIX + projectId);
  } catch {
    // Storage can be full or unavailable; the page still works for this session.
  }
}
