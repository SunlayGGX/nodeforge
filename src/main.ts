import './nodes/index.ts';
import './ui/panes/index.ts';
import { App } from './app.ts';
import { registerCommands } from './ui/commands.ts';
import { buildShell } from './ui/shell.ts';
import { examples } from './core/examples.ts';

const app = new App();
registerCommands(app);
const layout = buildShell(document.getElementById('app')!, app);

// optional ?example=<name> (used by tests/screenshots), else last session, else the first example
const want = new URLSearchParams(location.search).get('example');
if (want && examples[want]) void app.run(`example.${want}`);
else if (!app.restoreSession()) void app.run(`example.${Object.keys(examples)[0]}`);

// debugging / automation handle
Object.assign(window, { nf: { app, layout } });
