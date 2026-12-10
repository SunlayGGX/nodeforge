import './nodes/index.ts';
import './ui/panes/index.ts';
import { App, prefs } from './app.ts';
import { registerCommands } from './ui/commands.ts';
import { choiceDialog } from './ui/dialog.ts';
import { buildShell } from './ui/shell.ts';
import { examples } from './core/examples.ts';

const app = new App();
registerCommands(app);
const layout = buildShell(document.getElementById('app')!, app);
// debugging / automation handle
Object.assign(window, { nf: { app, layout, prefs } });
// with an autosave interval the last changes may still be pending
addEventListener('pagehide', () => app.flushAutosave());

// optional ?example=<name> (used by tests/screenshots), else the last session (asking first when it holds unsaved changes), else the first example
const want = new URLSearchParams(location.search).get('example');
if (want && examples[want]) void app.run(`example.${want}`);
else void startSession();

async function startSession(): Promise<void> {
  const meta = app.sessionMeta();
  const discard = meta?.dirty && (await choiceDialog('Recover Unsaved Changes',
    `The last session ended with unsaved changes to ${meta.file} (autosaved ${new Date(meta.time).toLocaleString()}). Recover them?`,
    ['Recover', 'Discard'])) === 1;
  if (discard || !app.restoreSession()) await app.run(`example.${Object.keys(examples)[0]}`);
}
