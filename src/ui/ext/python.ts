// UI of the python pack: File > Run Python Script… and Edit > Expression Language (for the selected nodes).
import type { App } from '../../app.ts';
import { loadPython, runScript, usePythonApp } from '../../python/runtime.ts';
import { modal } from '../dialog.ts';
import { h, pickFile } from '../dom.ts';
import { menuContributions } from '../shell.ts';

async function runScriptFile(app: App): Promise<void> {
  const f = await pickFile('.py');
  if (!f) return;
  const code = await f.text();
  app.status(`Running ${f.name}…`);
  try {
    usePythonApp(app);
    runScript(await loadPython(), app, code, f.name);
    app.status(`Ran ${f.name}`);
  } catch (e) {
    const tb = (e as Error).message;
    app.status(`${f.name}: ${tb.split('\n').at(-1)}`, 'error');
    await modal(`Python error in ${f.name}`, h('pre', { className: 'py-err', style: 'margin:0;max-width:80vw;max-height:60vh;overflow:auto;white-space:pre-wrap;font:12px Consolas,ui-monospace,monospace' }, tb), ['OK'], 0);
  }
}

menuContributions.File.push((app) => [{ label: 'Run Python Script…', action: () => void runScriptFile(app) }]);

menuContributions.Edit.push((app) => {
  const sel = app.selection;
  const item = (label: string, lang: string) => ({
    label, disabled: !sel.length, checked: sel.length > 0 && sel.every((n) => (n.exprLang ?? 'hscript') === lang),
    action: () => {
      for (const n of sel) n.exprLang = lang === 'hscript' ? undefined : lang;
      app.scene.touch();
      app.changed();
      app.status(`Parameter expressions of ${sel.length} node${sel.length > 1 ? 's' : ''} are now ${label}`);
    },
  });
  return [{ label: 'Expression Language', submenu: [item('HScript', 'hscript'), item('Python', 'python')] }];
});
