// UI extensions of the chop pack: applies Export CHOPs after every edit, and redraws when browser audio decoding finishes.
import type { App } from '../../app.ts';
import { chopHooks, syncExports } from '../../nodes/chop.ts';

function attach(app: App): void {
  // runs after the panes' own 'changed' listeners, so a change it makes is announced once more (not as an undo step)
  const sync = () => {
    if (syncExports(app.scene)) app.changed(false);
  };
  app.on('changed', sync);
  app.on('loaded', sync);
  chopHooks.refresh = () => app.changed(false);
  sync();
}

// the App is created after the pane modules load; main.ts publishes it as window.nf
const wait = setInterval(() => {
  const app = (globalThis as { nf?: { app?: App } }).nf?.app;
  if (!app) return;
  clearInterval(wait);
  attach(app);
}, 50);
