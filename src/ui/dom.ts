/** Creates an element: h('div', { className: 'x', onclick }, child, 'text'). */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & { style?: Partial<CSSStyleDeclaration> | string } & Record<string, any> = {}, ...kids: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const e: HTMLElementTagNameMap[K] = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k.startsWith('aria-') || k === 'role' || k === 'for') e.setAttribute(k, String(v));
    else (e as any)[k] = v;
  }
  for (const k of kids) if (k !== null && k !== undefined && k !== false) (e as HTMLElement).append(k);
  return e;
}

export const esc = (s: string): string => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Tracks a pointer drag on window until release. */
export function drag(onMove: (e: PointerEvent) => void, onUp?: (e: PointerEvent) => void): void {
  const up = (e: PointerEvent) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', up);
    onUp?.(e);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', up);
}

/** Triggers a browser download of text or a Blob. */
export function download(name: string, data: string | Blob, type = 'text/plain'): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(typeof data === 'string' ? new Blob([data], { type }) : data);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Opens a file picker and resolves with the chosen file (or null). */
export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept });
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
    input.click();
  });
}

// ----------------------------------------------------------------------------- hotkeys ('Ctrl+Alt+Shift+Key')

const KEY_NAMES = ['Escape', 'Delete', 'Space', 'Enter', 'Tab', 'Backspace', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
const KEY_ALIAS: Record<string, string> = {
  ...Object.fromEntries(KEY_NAMES.map((k) => [k.toLowerCase(), k])),
  esc: 'Escape', del: 'Delete', ins: 'Insert', return: 'Enter', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
};
const keyName = (k: string): string => (k === ' ' ? 'Space' : KEY_ALIAS[k.toLowerCase()] ?? (k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1)));
const withMods = (ctrl: boolean, alt: boolean, shift: boolean, key: string): string =>
  [ctrl && 'Ctrl', alt && 'Alt', shift && 'Shift', key].filter(Boolean).join('+');

/** Normalizes a key description: 'shift+ctrl+s' → 'Ctrl+Shift+S', 'esc' → 'Escape'. Modifier-only or empty → ''. */
export function normKey(s: string): string {
  const parts = s.endsWith('++') ? [...s.slice(0, -2).split('+'), '+'] : s.split('+');
  let ctrl = false, alt = false, shift = false, key = '';
  for (const raw of parts) {
    const p = raw === ' ' ? raw : raw.trim(), low = p.toLowerCase();
    if (!p) continue;
    if (['ctrl', 'control', 'cmd', 'command', 'meta'].includes(low)) ctrl = true;
    else if (low === 'alt' || low === 'option') alt = true;
    else if (low === 'shift') shift = true;
    else key = keyName(p);
  }
  return key ? withMods(ctrl, alt, shift, key) : '';
}

/** Key description of a key event ('Ctrl+Shift+S'; Cmd counts as Ctrl), or '' for a bare modifier. */
export function eventKey(e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): string {
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Dead', 'Unidentified', 'Process'].includes(e.key)) return '';
  // letters and digits follow the keyboard layout; Alt/Shift can turn them into symbols, so fall back to the physical key
  const key = /^[a-z0-9]$/i.test(e.key) ? e.key : /^(?:Key|Digit)(\w)$/.exec(e.code)?.[1] ?? e.key;
  return withMods(e.ctrlKey || e.metaKey, e.altKey, e.shiftKey, keyName(key));
}

/** Keys bound to more than one command: key → command ids (unbound '' entries are ignored). */
export function keyConflicts(bindings: Record<string, string>): Map<string, string[]> {
  const byKey = new Map<string, string[]>();
  for (const [id, k] of Object.entries(bindings)) if (k) byKey.set(k, [...(byKey.get(k) ?? []), id]);
  for (const [k, ids] of byKey) if (ids.length < 2) byKey.delete(k);
  return byKey;
}

/** True when keyboard input should go to a text field rather than hotkeys. */
export function isTyping(e: Event): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  if (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
  return t.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'button', 'file', 'color'].includes((t as HTMLInputElement).type);
}
