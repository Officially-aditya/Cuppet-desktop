// Code that runs inside a Browser tab page for the agent (see browser-agent.mjs).
//
// `pageAgent` is serialised with Function.prototype.toString and run with
// executeJavaScriptInIsolatedWorld, so it must not use anything from this module's scope. The isolated
// world shares the page's DOM but not its JavaScript globals: page scripts cannot read or change the
// element references kept here, and the page's own prototypes cannot be patched to fool them.

/** The isolated world the agent's page code runs in. Any number above 999 is free in Electron. */
export const AGENT_WORLD_ID = 1789;

/** The source that runs one page request in the isolated world. */
export function pageScript(request) {
  return `(${pageAgent.toString()})(${JSON.stringify(request ?? {})})`;
}

/**
 * Handles one request inside the page and returns a JSON-safe result.
 * Ops: snapshot, locate, describe-point, focus, field-value, select, scroll, wait, viewport, file-target, file-untarget.
 */
export function pageAgent(request) {
  const MAX_NAME = 100;
  const MAX_VALUE = 80;
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'combobox', 'listbox', 'textbox', 'searchbox', 'spinbutton', 'slider', 'treeitem']);
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'svg', 'canvas', 'iframe', 'object', 'embed']);
  const BLOCK_TAGS = new Set(['p', 'li', 'td', 'th', 'dd', 'dt', 'blockquote', 'pre', 'figcaption', 'caption', 'legend', 'label', 'div', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'form', 'fieldset', 'tr', 'ul', 'ol', 'table', 'dialog', 'summary', 'details', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  const LANDMARKS = { header: 'banner', footer: 'contentinfo', main: 'main', nav: 'navigation', aside: 'complementary', form: 'form', dialog: 'dialog' };

  const state = globalThis.__cuppetAgent && globalThis.__cuppetAgent.doc === document
    ? globalThis.__cuppetAgent
    : (globalThis.__cuppetAgent = { doc: document, next: 1, byRef: new Map(), refOf: new WeakMap() });

  const clean = (value, max) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const quote = (value) => JSON.stringify(value);

  function refFor(element) {
    let ref = state.refOf.get(element);
    if (!ref) {
      ref = `e${state.next++}`;
      state.refOf.set(element, ref);
      state.byRef.set(ref, new WeakRef(element));
    }
    return ref;
  }

  function elementFor(ref) {
    const element = state.byRef.get(String(ref ?? ''))?.deref();
    return element && element.isConnected ? element : null;
  }

  // False only when the element and everything in it is not rendered (display: none and the like).
  // A zero-size box can still have visible children (collapsed float containers, display: contents).
  function rendered(element) {
    if (typeof element.checkVisibility === 'function') return element.checkVisibility() || getComputedStyle(element).display === 'contents';
    return getComputedStyle(element).display !== 'none';
  }

  // True when the element itself takes up space on screen and is not visibility: hidden.
  function visible(element) {
    if (!rendered(element) || getComputedStyle(element).visibility === 'hidden') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function textOf(element) {
    return element instanceof HTMLElement ? element.innerText : element.textContent;
  }

  function inputRole(element) {
    const type = String(element.type || 'text').toLowerCase();
    if (type === 'hidden') return null;
    if (['button', 'submit', 'reset', 'image', 'file', 'color'].includes(type)) return 'button';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'range') return 'slider';
    if (type === 'number') return 'spinbutton';
    if (type === 'search') return 'searchbox';
    return 'textbox';
  }

  function roleOf(element) {
    const explicit = String(element.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit && explicit !== 'presentation' && explicit !== 'none' && explicit !== 'generic') return explicit;
    const tag = element.localName;
    if (tag === 'a' || tag === 'area') return element.hasAttribute('href') ? 'link' : null;
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return element.multiple || element.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') return inputRole(element);
    if (tag === 'option') return 'option';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return element.getAttribute('alt') ? 'img' : null;
    if (element.isContentEditable && !element.parentElement?.isContentEditable) return 'textbox';
    return LANDMARKS[tag] ?? null;
  }

  function labelledBy(element) {
    const ids = String(element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    return ids.map((id) => element.ownerDocument.getElementById(id)).filter(Boolean).map((item) => textOf(item)).join(' ');
  }

  function nameOf(element, role) {
    const tag = element.localName;
    const candidates = [labelledBy(element), element.getAttribute('aria-label')];
    if (['input', 'textarea', 'select'].includes(tag)) {
      if (element.labels?.length) candidates.push([...element.labels].map((label) => textOf(label)).join(' '));
      if (tag === 'input' && ['button', 'submit', 'reset'].includes(String(element.type).toLowerCase())) candidates.push(element.value);
      candidates.push(element.getAttribute('placeholder'), element.getAttribute('title'), element.getAttribute('alt'), element.getAttribute('name'));
    } else if (tag === 'img') {
      candidates.push(element.getAttribute('alt'), element.getAttribute('title'));
    } else {
      if (role !== 'textbox') candidates.push(textOf(element));
      candidates.push(element.getAttribute('title'));
      const image = element.querySelector?.('img[alt]');
      if (image) candidates.push(image.getAttribute('alt'));
    }
    for (const candidate of candidates) {
      const text = clean(candidate, MAX_NAME);
      if (text) return text;
    }
    return '';
  }

  function clickable(element) {
    if (element.hasAttribute('onclick')) return true;
    // Drag sources, such as cards on a board, are listed so they can be dragged.
    if (element.getAttribute('draggable') === 'true') return true;
    const tabindex = element.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) >= 0 && element.localName !== 'body') return true;
    if (getComputedStyle(element).cursor !== 'pointer') return false;
    // Only the outermost element with a pointer cursor: its children inherit the cursor.
    const parent = element.parentElement;
    return !parent || getComputedStyle(parent).cursor !== 'pointer';
  }

  function extras(element, role) {
    const parts = [];
    const tag = element.localName;
    if (role === 'heading') parts.push(`level=${tag.slice(1) || element.getAttribute('aria-level') || '?'}`);
    if (tag === 'input' || tag === 'textarea') {
      const type = String(element.type || '').toLowerCase();
      if (tag === 'input' && !['text', 'checkbox', 'radio', 'submit', 'button'].includes(type)) parts.push(`type=${type}`);
      if (['checkbox', 'radio'].includes(type)) parts.push(element.checked ? 'checked' : 'unchecked');
      else if (type === 'password') parts.push(element.value ? 'value="••••"' : 'value=""');
      else if (type !== 'file' && !['button', 'submit', 'reset', 'image'].includes(type)) parts.push(`value=${quote(clean(element.value, MAX_VALUE))}`);
      if (element.required) parts.push('required');
      if (element.readOnly) parts.push('readonly');
    } else if (tag === 'select') {
      const selected = [...element.selectedOptions].map((option) => clean(option.label || option.text, 40));
      parts.push(`value=${quote(selected.join(', '))}`);
      const options = [...element.options].slice(0, 12).map((option) => clean(option.label || option.text, 30));
      parts.push(`options=${quote(options.join(' | '))}${element.options.length > 12 ? ` (+${element.options.length - 12})` : ''}`);
    } else if (role === 'textbox' && element.isContentEditable) {
      parts.push(`value=${quote(clean(textOf(element), MAX_VALUE))}`);
    } else if (role === 'link') {
      const href = element.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) parts.push(`href=${quote(clean(href, 80))}`);
    }
    const ariaChecked = element.getAttribute('aria-checked');
    if (ariaChecked && !['input'].includes(tag)) parts.push(ariaChecked === 'true' ? 'checked' : ariaChecked === 'mixed' ? 'mixed' : 'unchecked');
    for (const flag of ['expanded', 'selected', 'pressed']) {
      const value = element.getAttribute(`aria-${flag}`);
      if (value === 'true') parts.push(flag);
      else if (value === 'false' && flag === 'expanded') parts.push('collapsed');
    }
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (element === deepActiveElement()) parts.push('focused');
    const rect = element.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) parts.push('offscreen');
    return parts;
  }

  function deepActiveElement() {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  function deepElementFromPoint(x, y) {
    let element = document.elementFromPoint(x, y);
    while (element?.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  }

  function describe(element) {
    if (!element) return 'nothing';
    const role = roleOf(element);
    const ref = state.refOf.get(element);
    const name = nameOf(element, role);
    const id = element.id ? `#${element.id}` : '';
    return `${ref ? `[${ref}] ` : ''}${role || element.localName}${id}${name ? ` ${quote(name)}` : ''}`;
  }

  function containsDeep(outer, inner) {
    for (let node = inner; node; node = node.parentNode || node.host) if (node === outer) return true;
    return false;
  }

  function snapshot({ maxElements = 300, maxText = 6000 } = {}) {
    const lines = [];
    let elements = 0;
    let omitted = 0;
    let textBudget = Math.max(0, Number(maxText) || 0);
    let pendingText = '';
    const flushText = () => {
      const text = clean(pendingText, 300);
      pendingText = '';
      if (!text || textBudget <= 0) return;
      textBudget -= text.length;
      lines.push(`text ${quote(text)}`);
    };
    const visit = (node, insideInteractive, quiet = false) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!insideInteractive && !quiet) pendingText += ` ${node.data}`;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
      const element = node.nodeType === Node.ELEMENT_NODE ? node : null;
      if (element) {
        if (SKIP_TAGS.has(element.localName)) return;
        if (element.getAttribute('aria-hidden') === 'true') return;
        if (!rendered(element)) return;
      }
      let interactive = insideInteractive;
      let silent = quiet;
      const block = element && BLOCK_TAGS.has(element.localName);
      if (block) flushText();
      if (element && !insideInteractive) {
        const role = roleOf(element);
        const shown = visible(element) || (element.labels?.length > 0 && [...element.labels].some((label) => visible(label)));
        const isInteractive = shown && (INTERACTIVE_ROLES.has(role) || (role !== 'heading' && clickable(element)));
        if (role === 'heading' && !quiet) {
          flushText();
          lines.push(`heading ${quote(clean(textOf(element), MAX_NAME))} ${extras(element, role).join(' ')}`.trim());
          // The heading's text is in its line; links and buttons inside it are still listed below it.
          silent = true;
        }
        if (role && Object.values(LANDMARKS).includes(role) && element.localName !== 'form') {
          flushText();
          const label = clean(element.getAttribute('aria-label') || labelledBy(element), 60);
          lines.push(`-- ${role}${label ? ` ${quote(label)}` : ''}`);
        }
        if (isInteractive) {
          flushText();
          if (elements >= maxElements) omitted += 1;
          else {
            elements += 1;
            const name = nameOf(element, role);
            lines.push(`[${refFor(element)}] ${role || 'clickable'}${name ? ` ${quote(name)}` : ''}${extras(element, role).map((part) => ` ${part}`).join('')}`);
          }
          interactive = true;
        } else if (shown && scrollContainer(element)) {
          flushText();
          const name = clean(element.getAttribute('aria-label') || labelledBy(element) || element.getAttribute('title'), 60);
          lines.push(`[${refFor(element)}] scrollable${name ? ` ${quote(name)}` : ''} scrolled to y=${Math.round(element.scrollTop)} of ${element.scrollHeight}`);
        }
      }
      if (element?.localName === 'select') return;
      if (element?.shadowRoot) visit(element.shadowRoot, interactive, silent);
      for (const child of node.childNodes) visit(child, interactive, silent);
      if (block) flushText();
    };
    if (document.body) visit(document.body, false);
    flushText();
    const scroller = document.scrollingElement || document.documentElement;
    return {
      title: document.title,
      url: location.href,
      viewport: { width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), scrollWidth: scroller.scrollWidth, scrollHeight: scroller.scrollHeight },
      lines,
      elements,
      omitted,
      textTruncated: textBudget <= 0,
    };
  }

  function locate({ ref, scroll = true }) {
    let element = elementFor(ref);
    if (!element) return { error: 'stale' };
    if (scroll) element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    let rect = element.getBoundingClientRect();
    // A styled checkbox or radio is often a zero-size input with a visible label.
    if ((rect.width < 1 || rect.height < 1) && element.labels?.length) {
      element = element.labels[0];
      rect = element.getBoundingClientRect();
    }
    if (rect.width < 1 && rect.height < 1) return { error: 'not-visible', description: describe(element) };
    const left = Math.max(rect.left, 0);
    const right = Math.min(rect.right, innerWidth);
    const top = Math.max(rect.top, 0);
    const bottom = Math.min(rect.bottom, innerHeight);
    if (right <= left || bottom <= top) return { error: 'offscreen', description: describe(element) };
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    const hit = deepElementFromPoint(x, y);
    const target = elementFor(ref);
    const covered = hit && !containsDeep(element, hit) && !containsDeep(hit, element) && !(target?.labels && [...target.labels].some((label) => containsDeep(label, hit)));
    return {
      x,
      y,
      description: describe(target || element),
      disabled: Boolean(target?.disabled || target?.getAttribute?.('aria-disabled') === 'true'),
      covered: covered ? describe(hit) : null,
    };
  }

  function focus({ ref, clear = true }) {
    const element = elementFor(ref);
    if (!element) return { error: 'stale' };
    const tag = element.localName;
    const textField = tag === 'textarea' || (tag === 'input' && inputRole(element) !== null && !['button', 'checkbox', 'radio', 'range', 'color', 'file'].includes(String(element.type || 'text').toLowerCase()));
    const editable = textField || element.isContentEditable;
    if (!editable) return { error: 'not-editable', description: describe(element) };
    if (element.disabled || element.readOnly) return { error: 'read-only', description: describe(element) };
    element.focus({ preventScroll: false });
    if (clear) {
      if (textField) element.select();
      else {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } else if (textField) {
      try { element.setSelectionRange(element.value.length, element.value.length); } catch {}
    } else {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    return { focused: deepActiveElement() === element, description: describe(element), hadValue: Boolean(textField ? element.value : textOf(element)) };
  }

  function fieldValue({ ref, raw = false }) {
    const element = elementFor(ref);
    if (!element) return { error: 'stale' };
    const value = 'value' in element && element.localName !== 'button' ? String(element.value) : textOf(element);
    return { value: raw ? value : clean(value, 200), password: element.type === 'password' };
  }

  function select({ ref, values }) {
    const element = elementFor(ref);
    if (!element) return { error: 'stale' };
    if (element.localName !== 'select') return { error: 'not-select', description: describe(element) };
    if (element.disabled) return { error: 'read-only', description: describe(element) };
    const wanted = (Array.isArray(values) ? values : [values]).map((value) => String(value));
    const options = [...element.options];
    const matched = [];
    for (const value of wanted) {
      const option = options.find((item) => item.value === value)
        ?? options.find((item) => clean(item.label || item.text, 200) === clean(value, 200))
        ?? options.find((item) => clean(item.label || item.text, 200).toLowerCase() === clean(value, 200).toLowerCase());
      if (!option) return { error: 'no-option', value, options: options.slice(0, 30).map((item) => clean(item.label || item.text, 40)) };
      matched.push(option);
      if (!element.multiple) break;
    }
    for (const option of options) option.selected = matched.includes(option);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return { selected: matched.map((option) => clean(option.label || option.text, 60)), description: describe(element) };
  }

  function scrollContainer(element) {
    if (element === document.body || element === document.documentElement) return false;
    const style = getComputedStyle(element);
    return (/(auto|scroll|overlay)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1)
      || (/(auto|scroll|overlay)/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1);
  }

  function scrollable(element) {
    for (let node = element; node && node.nodeType === Node.ELEMENT_NODE; node = node.parentElement || node.getRootNode()?.host) {
      if (scrollContainer(node)) return node;
    }
    return null;
  }

  function scroll({ ref, direction = 'down', amount }) {
    let target = null;
    if (ref) {
      const element = elementFor(ref);
      if (!element) return { error: 'stale' };
      target = scrollable(element);
      if (!target) {
        element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        return { moved: true, description: `scrolled ${describe(element)} into view` };
      }
    }
    const page = document.scrollingElement || document.documentElement;
    if (!target) {
      const pageScrolls = page.scrollHeight > innerHeight + 1 || page.scrollWidth > innerWidth + 1;
      target = pageScrolls ? page : scrollable(deepElementFromPoint(innerWidth / 2, innerHeight / 2)) || page;
    }
    const vertical = !['left', 'right'].includes(direction);
    const viewSize = target === page ? (vertical ? innerHeight : innerWidth) : (vertical ? target.clientHeight : target.clientWidth);
    const step = Number.isFinite(amount) && amount > 0 ? amount : Math.round(viewSize * 0.8);
    const before = { x: target.scrollLeft, y: target.scrollTop };
    if (direction === 'top') target.scrollTo({ top: 0, behavior: 'instant' });
    else if (direction === 'bottom') target.scrollTo({ top: target.scrollHeight, behavior: 'instant' });
    else target.scrollBy({ left: direction === 'left' ? -step : direction === 'right' ? step : 0, top: direction === 'up' ? -step : direction === 'down' ? step : 0, behavior: 'instant' });
    const after = { x: Math.round(target.scrollLeft), y: Math.round(target.scrollTop) };
    return {
      moved: after.x !== Math.round(before.x) || after.y !== Math.round(before.y),
      container: target === page ? 'page' : describe(target),
      position: after,
      size: { width: target.scrollWidth, height: target.scrollHeight, viewWidth: viewSize },
    };
  }

  function wait({ text, selector, gone = false }) {
    let found = false;
    if (selector) {
      let matches;
      try { matches = [...document.querySelectorAll(String(selector))]; } catch { return { error: 'bad-selector' }; }
      found = matches.some((element) => visible(element));
    } else if (text) {
      found = String(document.body?.innerText ?? '').toLowerCase().includes(String(text).toLowerCase());
    }
    return { matched: gone ? !found : found, readyState: document.readyState };
  }

  function describePoint({ x, y }) {
    return { description: describe(deepElementFromPoint(Number(x), Number(y))) };
  }

  // Marks a file input so the DevTools session can find the same element (it cannot see this world's
  // references). The mark is removed again by `file-untarget` right after the files are set.
  function fileTarget({ ref, token }) {
    const element = elementFor(ref);
    if (!element) return { error: 'stale' };
    const input = element.localName === 'input' && String(element.type).toLowerCase() === 'file' ? element : null;
    if (!input) return { fileInput: false, description: describe(element) };
    state.uploadTarget = input;
    input.setAttribute('data-cuppet-upload', String(token));
    return { fileInput: true, multiple: Boolean(input.multiple), disabled: Boolean(input.disabled), accept: String(input.accept || ''), description: describe(input) };
  }

  function fileUntarget() {
    state.uploadTarget?.removeAttribute('data-cuppet-upload');
    state.uploadTarget = null;
    return { ok: true };
  }

  switch (request?.op) {
    case 'snapshot': return snapshot(request);
    case 'locate': return locate(request);
    case 'focus': return focus(request);
    case 'field-value': return fieldValue(request);
    case 'select': return select(request);
    case 'scroll': return scroll(request);
    case 'wait': return wait(request);
    case 'describe-point': return describePoint(request);
    case 'file-target': return fileTarget(request);
    case 'file-untarget': return fileUntarget();
    case 'viewport': return { width: innerWidth, height: innerHeight, url: location.href };
    default: return { error: 'unknown-op' };
  }
}
