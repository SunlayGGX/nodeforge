import { h } from './dom.ts';

export type Field = { name: string; label: string; value?: string; type?: 'text' | 'number' | 'textarea' | 'select'; options?: string[] };

/** Modal form dialog. Resolves with field values, or null when cancelled. */
export function formDialog(title: string, fields: Field[], ok = 'Accept', message = ''): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
    const body = h('div', { className: 'dlg-body' }, message ? h('p', { className: 'dlg-msg' }, message) : null);
    for (const f of fields) {
      const id = 'dlg_' + f.name;
      const input =
        f.type === 'textarea' ? h('textarea', { id, value: f.value ?? '' })
          : f.type === 'select' ? h('select', { id }, ...(f.options ?? []).map((o) => h('option', { value: o, selected: o === f.value }, o)))
            : h('input', { id, type: f.type ?? 'text', value: f.value ?? '' });
      inputs.set(f.name, input);
      body.append(h('label', { className: 'dlg-row', for: id }, h('span', {}, f.label), input));
    }
    const finish = (ok: boolean) => {
      overlay.remove();
      resolve(ok ? Object.fromEntries([...inputs].map(([k, v]) => [k, v.value])) : null);
    };
    const overlay = h('div', { className: 'dlg-overlay' },
      h('div', { className: 'dlg', role: 'dialog', 'aria-label': title },
        h('div', { className: 'dlg-title' }, title), body,
        h('div', { className: 'dlg-buttons' },
          h('button', { onclick: () => finish(true), className: 'primary' }, ok),
          h('button', { onclick: () => finish(false) }, 'Cancel'))));
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') finish(false);
      if (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'TEXTAREA') finish(true);
      e.stopPropagation();
    });
    document.body.append(overlay);
    (inputs.values().next().value as HTMLElement | undefined)?.focus();
  });
}

/** Non-blocking message box. */
export function messageDialog(title: string, text: string): Promise<void> {
  return formDialog(title, [], 'OK', text).then(() => undefined);
}
