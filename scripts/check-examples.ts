// Cooks every example scene in Node (no DOM) and reports node errors. Usage: node scripts/check-examples.ts
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { examples } from '../src/core/examples.ts';

let bad = 0;
for (const [name, build] of Object.entries(examples)) {
  const s = new Scene();
  const t0 = performance.now();
  try {
    build(s);
    for (const f of [1, 12]) for (const obj of s.objects()) s.objectGeometry(obj, f);
    for (const lop of s.mgr('stage').list()) if (lop.flags.display) s.cook(lop, 1);
  } catch (e) {
    bad++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
    continue;
  }
  const errs = [...s.walk()].filter((n) => n.error).map((n) => `${n.path()}: ${n.error}`);
  if (errs.length) bad++;
  console.log(`${errs.length ? 'ERR ' : 'ok  '} ${name} (${Math.round(performance.now() - t0)} ms)${errs.length ? '\n     ' + errs.join('\n     ') : ''}`);
}
process.exit(bad ? 1 : 0);
