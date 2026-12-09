// Publishes release/site to the gh-pages branch of origin (force-pushed single commit, so the branch stays small).
// Usage: node scripts/publish-pages.mjs   (run scripts/build-site.mjs first)
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';

if (!existsSync('release/site/index.html')) throw new Error('release/site is missing: run node scripts/build-site.mjs first');
const git = (args, cwd = '.') => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const origin = git(['remote', 'get-url', 'origin']);
const email = git(['config', 'user.email']), name = git(['config', 'user.name']);
const dir = 'release/site';
rmSync(`${dir}/.git`, { recursive: true, force: true });
git(['init', '-q', '-b', 'gh-pages'], dir);
git(['-c', `user.email=${email}`, '-c', `user.name=${name}`, 'add', '-A'], dir);
git(['-c', `user.email=${email}`, '-c', `user.name=${name}`, 'commit', '-qm', 'Publish download site'], dir);
execFileSync('git', ['push', '-f', origin, 'gh-pages'], { cwd: dir, stdio: 'inherit' });
rmSync(`${dir}/.git`, { recursive: true, force: true });
console.log('pushed gh-pages');
