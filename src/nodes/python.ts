// Node pack: python. Python SOP, Python Script TOP and the Python parameter expression language (src/python).
import { Geometry } from '../core/geometry.ts';
import { defineNode, defineSop, exprLanguages, P } from '../core/scene.ts';
import { evalPython, python, PYTHON_TYPES, runForNode, runWorkItem } from '../python/runtime.ts';
import { registerIcon } from '../ui/icons.ts';
import type { WorkItem } from './top.ts';

const SECURITY = 'Security: Python saved in a scene file runs when the scene cooks, with the same privileges as the app: it can read and change the scene and use the network and browser storage. Only open scenes you trust.';

registerIcon('python', '<path d="M4 7l5 5-5 5"/><path d="M12 17h8"/>', '#e8c547');
PYTHON_TYPES.add('sop/python').add('top/pythonscript');

defineSop({
  type: 'python', label: 'Python', category: 'Utility', icon: 'python', inputs: 4, inputLabels: ['Geometry', 'Input 2', 'Input 3', 'Input 4'],
  parms: [
    P.code('python', 'Python Code', 'node = hou.pwd()\ngeo = node.geometry()\n\n# Add code to modify geo, for example:\n# for point in geo.points():\n#     point.setPosition(point.position() + hou.Vector3(0, 0.1, 0))\n', { help: 'Python 3 with the hou module. Ctrl+Enter applies' }),
  ],
  // shortcut: reading other nodes doesn't make it recook (only its parms and inputs do); track hou reads if scripts need it
  timeDependent: (p) => /\b(frame|time|intFrame)\s*\(/.test(p.python),
  help: 'Runs Python code (CPython 3, in WebAssembly) on every cook. `node = hou.pwd()` is this node and `geo = node.geometry()` an editable copy of the first input: move points, add points, polygons and attributes (`geo.addAttrib(hou.attribType.Point, "mass", 1.0)`); `pointFloatAttribValues` / `setPointFloatAttribValues` move whole attributes at once. Other inputs: `node.inputs()[1].geometry()` (read-only). Errors show the Python traceback; `print` goes to the Python Shell. The first cook loads Python (a few seconds), then the node recooks. ' + SECURITY,
  cook([src = new Geometry()], p, ctx) {
    const r = python(ctx.scene);
    if (!r) {
      ctx.warn('Loading Python…');
      return src;
    }
    const geo = src.clone();
    runForNode(r, ctx.scene, ctx.node, ctx.frame, p.python, geo);
    return geo;
  },
});

defineNode({
  context: 'top', type: 'pythonscript', label: 'Python Script', category: 'Processors', icon: 'python', inputs: 1, inputLabels: ['Upstream items'],
  parms: [P.code('script', 'Script', "work_item.setFloatAttrib('scale', 1 + work_item.index * 0.5)\n", { help: 'Python 3 run once per work item, with work_item and hou' })],
  help: 'Runs a Python script once per upstream work item (or once without input). `work_item.index`, `work_item.attribValue(name)`, `work_item.setIntAttrib / setFloatAttrib / setStringAttrib(name, value)` read and write the item\'s attributes; `hou` edits the scene (one undo step). A script that raises fails its item (the error attribute holds the message, the node warning the traceback). ' + SECURITY,
  cook([up]: (WorkItem[] | null)[], p, ctx) {
    const r = python(ctx.scene);
    if (!r) {
      ctx.warn('Loading Python…');
      return up ?? [];
    }
    const errors: string[] = [];
    const items = (up ?? [{ index: 0, attribs: {} }]).map((w, i): WorkItem => {
      const res = runWorkItem(r, ctx.scene, ctx.node, ctx.frame, p.script, i, w.attribs);
      const item: WorkItem = { index: i, attribs: res.attribs, outputs: w.outputs, state: res.error ? 'failed' : 'cooked' };
      if (res.error) {
        errors.push(res.error);
        item.attribs.error = res.error.split('\n').at(-1)!;
      }
      return item;
    });
    if (errors.length) ctx.warn(`${errors.length} of ${items.length} work items failed:\n${errors[0]}`);
    return items;
  },
});

exprLanguages.python = (src, { scene, node, frame }) => {
  const r = python(scene);
  if (!r) throw new Error('Python is loading');
  return evalPython(r, scene, node, frame, src);
};
