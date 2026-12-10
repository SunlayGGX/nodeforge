import { h } from './dom.ts';

export type Field = { name: string; label: string; value?: string; type?: 'text' | 'number' | 'textarea' | 'select'; options?: string[] };

/**
 * Modal dialog around any content. Resolves with the index of the clicked button, or -1 when closed with Escape.
 * `enter` is the button that Enter triggers (and that is drawn as primary); -1 = none.
 */
export function modal(title: string, content: Node, buttons: string[] = ['Close'], enter = -1): Promise<number> {
  return new Promise((resolve) => {
    const finish = (i: number) => {
      overlay.remove();
      resolve(i);
    };
    const overlay = h('div', { className: 'dlg-overlay' },
      h('div', { className: 'dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { className: 'dlg-title' }, title),
        h('div', { className: 'dlg-body' }, content),
        h('div', { className: 'dlg-buttons' }, ...buttons.map((b, i) => h('button', { className: i === enter ? 'primary' : '', onclick: () => finish(i) }, b)))));
    overlay.addEventListener('keydown', (e) => {
      const tag = (e.target as HTMLElement).tagName;
      if (e.key === 'Escape') finish(-1);
      else if (e.key === 'Enter' && enter >= 0 && tag !== 'TEXTAREA' && tag !== 'BUTTON') finish(enter); // buttons click themselves
      e.stopPropagation(); // keep app hotkeys out of dialogs
    });
    document.body.append(overlay);
    overlay.querySelector<HTMLElement>('input, select, textarea, button.primary')?.focus();
  });
}

/** Modal form dialog. Resolves with field values, or null when cancelled. */
export async function formDialog(title: string, fields: Field[], ok = 'Accept', message = ''): Promise<Record<string, string> | null> {
  const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
  const body = h('div', { className: 'dlg-form' }, message ? h('p', { className: 'dlg-msg' }, message) : null);
  for (const f of fields) {
    const id = 'dlg_' + f.name;
    const input =
      f.type === 'textarea' ? h('textarea', { id, value: f.value ?? '' })
        : f.type === 'select' ? h('select', { id }, ...(f.options ?? []).map((o) => h('option', { value: o, selected: o === f.value }, o)))
          : h('input', { id, type: f.type ?? 'text', value: f.value ?? '' });
    inputs.set(f.name, input);
    body.append(h('label', { className: 'dlg-row', for: id }, h('span', {}, f.label), input));
  }
  const i = await modal(title, body, [ok, 'Cancel'], 0);
  return i === 0 ? Object.fromEntries([...inputs].map(([k, v]) => [k, v.value])) : null;
}

/** Message box; resolves when closed. */
export async function messageDialog(title: string, text: string): Promise<void> {
  await modal(title, h('p', { className: 'dlg-msg' }, text), ['OK'], 0);
}

/** Asks a question; resolves with the index of the chosen answer (-1 when dismissed). The first answer is the default. */
export function choiceDialog(title: string, text: string, answers: string[]): Promise<number> {
  return modal(title, h('p', { className: 'dlg-msg' }, text), answers, 0);
}
