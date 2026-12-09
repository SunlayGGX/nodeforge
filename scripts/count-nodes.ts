import { registry } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
const c: Record<string, number> = {};
for (const d of registry.values()) if (!d.hidden) c[d.context] = (c[d.context] ?? 0) + 1;
console.log(JSON.stringify(c), Object.values(c).reduce((a, b) => a + b, 0));
