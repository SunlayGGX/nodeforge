// Vite config. Python (Pyodide) loads at run time from <base>/pyodide/: in dev it's served from node_modules,
// on build the files are copied into <outDir>/pyodide/ (src/python/runtime.ts imports pyodide.mjs from there).
import { copyFileSync, createReadStream, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const FILES = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
const TYPES: Record<string, string> = { mjs: 'text/javascript', wasm: 'application/wasm', zip: 'application/zip', json: 'application/json' };

function pyodide(): Plugin {
  const src = resolve('node_modules/pyodide');
  let outDir = 'dist';
  return {
    name: 'nodeforge-pyodide',
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use('/pyodide/', (req, res, next) => {
        const name = (req.url ?? '').split('?')[0].slice(1);
        if (!FILES.includes(name)) return next();
        res.setHeader('Content-Type', TYPES[name.split('.').pop()!]);
        createReadStream(resolve(src, name)).pipe(res);
      });
    },
    writeBundle() {
      mkdirSync(resolve(outDir, 'pyodide'), { recursive: true });
      for (const f of FILES) copyFileSync(resolve(src, f), resolve(outDir, 'pyodide', f));
    },
  };
}

// the bare 'pyodide' import is the Node (tests) branch only: keep it out of the browser bundle
export default defineConfig({ plugins: [pyodide()], optimizeDeps: { exclude: ['pyodide'] }, build: { rolldownOptions: { external: ['pyodide'] } } });
