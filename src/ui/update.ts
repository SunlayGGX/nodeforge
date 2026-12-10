// Help > Check for Updates: compares this build's version with the latest GitHub release.
import { messageDialog, modal } from './dialog.ts';
import { h } from './dom.ts';

const LATEST = 'https://api.github.com/repos/SunlayGGX/nodeforge/releases/latest';

/** True when version `a` (e.g. "v0.1.0") is newer than `b` ("0.0.2"); pre-release suffixes are ignored. */
export function isNewer(a: string, b: string): boolean {
  const parse = (v: string) => v.replace(/^v/, '').split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export async function checkForUpdates(version: string): Promise<void> {
  let rel: { tag_name: string; name?: string; html_url: string };
  try {
    // no-store: GitHub sends max-age=60, and a manual check must not answer from the HTTP cache (stale, or "works" offline)
    const res = await fetch(LATEST, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    rel = await res.json();
  } catch (e) {
    return messageDialog('Check for Updates', `Could not reach GitHub to check for updates: ${(e as Error).message}`);
  }
  if (!isNewer(rel.tag_name, version)) return messageDialog('Check for Updates', `Nodeforge ${version} is the latest version.`);
  const pick = await modal('Update Available', h('p', {}, `${rel.name || rel.tag_name} is available (you have ${version}).`), ['Download', 'Later'], 0);
  // the desktop shell opens http(s) window.open targets in the user's browser
  if (pick === 0) window.open(rel.html_url, '_blank', 'noopener');
}
