// VEX syntax highlighting: code -> HTML with vx-* span classes (styled in src/ui/ext/vex.css).
// DOM is only touched when attachVexHighlight is called, so Node tests can import this file.
import { TYPES } from './parse.ts';
import { SIGS } from './lib.ts';

const KW = new Set(['if', 'else', 'for', 'foreach', 'while', 'do', 'break', 'continue', 'return', 'function', 'const', 'export']);
const RE = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)|((?<![\w@])(?:[fivpusd234](?:\[\])?)?@[A-Za-z_]\w*)|((?<![\w.])(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|([A-Za-z_]\w*)(?=(\s*\()?)/g;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function highlightVex(code: string): string {
  let out = '', last = 0;
  for (const m of code.matchAll(RE)) {
    const [s, com, str, at, num, id, call] = m;
    const cls = com ? 'c' : str ? 's' : at ? 'at' : num ? 'n' : KW.has(id) ? 'k' : TYPES.has(id) ? 't' : call && SIGS.has(id) ? 'f' : '';
    out += esc(code.slice(last, m.index)) + (cls ? `<span class="vx-${cls}">${esc(s)}</span>` : esc(s));
    last = m.index + s.length;
  }
  return out + esc(code.slice(last));
}

/**
 * Wraps a code textarea so its text is drawn highlighted underneath (the textarea stays the editor).
 * Returns the wrapper to insert in place of the textarea.
 */
export function attachVexHighlight(ta: HTMLTextAreaElement): HTMLElement {
  const box = document.createElement('div'), pre = document.createElement('pre');
  box.className = 'vex-edit';
  pre.setAttribute('aria-hidden', 'true');
  box.append(pre, ta);
  let styled = false;
  const sync = () => {
    if (!styled && ta.isConnected) {
      const cs = getComputedStyle(ta);
      for (const k of ['fontFamily', 'fontSize', 'lineHeight', 'letterSpacing', 'tabSize', 'padding', 'borderWidth', 'borderRadius'] as const) pre.style[k] = cs[k];
      styled = true;
    }
    pre.innerHTML = highlightVex(ta.value) + '\n';
    pre.scrollTop = ta.scrollTop;
    pre.scrollLeft = ta.scrollLeft;
  };
  for (const ev of ['input', 'keyup', 'scroll']) ta.addEventListener(ev, sync); // keyup: Tab inserts via setRangeText (no input event)
  new ResizeObserver(sync).observe(ta);
  return box;
}
