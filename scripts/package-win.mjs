// Builds the Windows desktop app and its MSI installer:
//   1. vite build (relative base) → release/stage/dist
//   2. Electron packager → release/Nodeforge-win32-x64
//   3. WiX v5 (local tool in .tools/, see README) → release/Nodeforge-<version>-x64.msi
// Usage: node scripts/package-win.mjs   (needs: npm install, dotnet tool install wix --version 5.0.2 --tool-path .tools,
//        .tools/wix extension add WixToolset.UI.wixext/5.0.2 WixToolset.Util.wixext/5.0.2)
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { packager } from '@electron/packager';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const electronVersion = JSON.parse(readFileSync('node_modules/electron/package.json', 'utf8')).version;
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });

rmSync('release/stage', { recursive: true, force: true });
run('npx', ['vite', 'build', '--base', './', '--outDir', 'release/stage/dist', '--emptyOutDir']);
mkdirSync('release/stage/electron', { recursive: true });
copyFileSync('electron/main.cjs', 'release/stage/electron/main.cjs');
copyFileSync('build/icon.ico', 'release/stage/electron/icon.ico');
writeFileSync('release/stage/package.json', JSON.stringify({ name: 'nodeforge', productName: 'Nodeforge', version: pkg.version, description: pkg.description, main: 'electron/main.cjs', license: 'MIT' }, null, 2));

const [appDir] = await packager({
  dir: 'release/stage', out: 'release', name: 'Nodeforge', executableName: 'Nodeforge', platform: 'win32', arch: 'x64',
  electronVersion, appVersion: pkg.version, buildVersion: pkg.version, overwrite: true, asar: true, prune: false,
  icon: 'build/icon.ico', appCopyright: 'Copyright (c) 2026 SunlayGGX (MIT License)',
  win32metadata: { CompanyName: 'Nodeforge', ProductName: 'Nodeforge', FileDescription: 'Nodeforge', OriginalFilename: 'Nodeforge.exe' },
});
console.log('packaged', appDir);

// license page: LICENSE as RTF
const esc = (t) => t.replace(/[\\{}]/g, (c) => '\\' + c);
const paras = readFileSync('LICENSE', 'utf8').trim().split(/\r?\n\r?\n/).map((p) => esc(p.replace(/\r?\n/g, ' ')));
writeFileSync('installer/license.rtf', `{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Segoe UI;}}\\fs18\n${paras.join('\\par\\par\n')}\\par}\n`);

const msi = `release/Nodeforge-${pkg.version}-x64.msi`;
run(resolve('.tools', 'wix'), ['build', 'installer/Nodeforge.wxs', 'installer/ui.wxs', '-arch', 'x64', '-d', `Version=${pkg.version}`, '-bindpath', `app=${resolve(appDir)}`,
  '-ext', 'WixToolset.UI.wixext', '-ext', 'WixToolset.Util.wixext', '-o', msi]);
console.log('built', msi);
