# Nodeforge architecture and developer guide

Nodeforge is a browser app (TypeScript, three.js, Vite) that mirrors the Houdini workflow: a hierarchy of node networks (`/obj/geo1/box1`), contexts (OBJ, SOP, VOP, MAT, COP, CHOP, TOP, ROP), parameters with expressions and keyframes, and a Houdini-like UI with menus, shelves, tabbed panes and a playbar. Do not use SideFX names, logos or icon artwork. Node *type names* (`attribwrangle`, `xform` …) and UI labels that describe features are fine.

## Run and check

```bash
npm run dev                              # dev server (a shared one usually runs at http://localhost:5179)
npx tsc -p .                             # type check (strict, erasable TS only: no enums, no parameter properties, no namespaces)
node --test tests/<file>.test.ts         # one test file (Node runs .ts directly)
npm test                                 # all tests
node scripts/shot.mjs <url> <out.png> [steps…]   # headless Edge screenshot + console errors
```

`shot.mjs` steps: `wait:ms`, `key:Tab`, `type:text`, `click:x,y`, `dblclick:x,y`, `eval:<js>` (prints the result), `size:WxH`. The page exposes `window.nf = { app, layout, prefs }`. Use `?example=<name>` to load an example scene (see `src/core/examples.ts`). Example:

```bash
node scripts/shot.mjs "http://localhost:5179/?example=Particle%20fountain" out.png "eval:nf.app.dive(nf.app.scene.node('/obj/fountain'))" "eval:nf.layout.openTab('spreadsheet')" wait:500
```

Read the PNG to check the UI visually. Imports must use the `.ts` extension. Type-only imports must use `import type` (the code runs unbundled under Node in tests).

## Core (`src/core`) — owned by the lead; do not edit, ask instead

| File | What |
|---|---|
| `geometry.ts` | `Geometry`: `points` (attribute map, `P` always present), `prims` (`{pts, closed}`; CCW = front), `primAttribs`, `detail`, `volumes: Volume[]`. Attributes: `{size, data, type?}`; `type: 'string'` holds strings (size 1). Groups are int attributes named `group:<name>`; use `geo.group(cls, name)`, `geo.setGroup(cls, name, mask)`, `geo.groupNames(cls)`. Helpers: `addPoint`, `addPrim`, `addAttrib(cls, name, size, def?, type?)`, `addStringAttrib`, `clone`, `append`, `Geometry.merge`, `transform(Matrix4)`, `primNormal` (Newell, length = 2×area), `primCentroid`, `computePointNormals`, `keepPoints(mask)`, `keepPrims(mask)` (drops unused points), `keepPrimsOnly(mask)`, `bbox()`. **Vertex attributes**: `vertexAttribs` (class `'vertex'`), indexed by flat vertex number: vertex k of prim p is `vertexOffsets()[p] + k`; `numVertices`; `addPrim`, `append`, `clone`, `keepPrims*`, `keepPoints` and `transform` keep them in sync, and after every cook mismatched ones are dropped (`validateVertexAttribs`), so nodes that rebuild prims must carry them explicitly (see `withPrims` in `src/geo/vec.ts`). Vertex values win over point values (`vertexOrPoint`). **Packed prims**: one point plus `prim.packed = { geo, m }` (shared, never-mutated payload and a row-major 3x3); `addPacked`, `hasPacked`, `packedTransform`, `unpack(mask?)`; `transform` and `bbox` handle them. `Volume`: dense scalar grid with `res`, `min`, `max`, `data: Float32Array`, `index`, `get`, `pos`, `sample` (trilinear), `voxelSize`, `clone`. |
| `scene.ts` | `Scene`, `Network`, `Node`, node `registry`, `defineNode`, `defineSop`, cooking, parameters, keyframes, paths, digital assets, save/load. Also re-exports `parms.ts`. |
| `parms.ts` | `ParmDef`, parm types, `P.*` builders (`P.float`, `P.vec3`, `P.menu`, `P.ramp`, `P.group()` …), ramps (`evalRamp`), keyframe channels (`evalChannel`). |
| `expr.ts` | Expression scope (Math, `fit`, `rand`, `noise`, vector helpers …), `rand`, `rng(seed)` (seeded generator), `noise3`, `curlNoise`, `runSnippet` (wrangle entry point). Wrangle code is real VEX, compiled by `src/vex/*` (parser, type checker, JS code generation, 235 built-ins); old JavaScript-flavoured snippets fall back to the legacy runtime. `rand`, `noise3` and `curlNoise` live in `src/vex/noise.ts` and are re-exported. |
| `groups.ts` | `groupMask(geo, cls, pattern)`: Houdini group patterns (`0-10:2`, names, `@P.y>0`, `!`, `^`), plus `pointsOfPrims`, `primsOfPoints`, `affectedPoints`. |
| `spatial.ts` | `PointIndex`: hash grid for `within(x,y,z,r,max)` and `nearest(x,y,z)`. |
| `obj.ts` | OBJ import/export. |
| `examples.ts` | Example scenes and `buildObject(scene, name, specs)` for building SOP networks from specs. |

### Defining nodes

```ts
import { defineSop, defineNode, P } from '../core/scene.ts';
import { Geometry } from '../core/geometry.ts';

defineSop({
  type: 'peak', label: 'Peak', category: 'Deform', icon: 'peak',
  inputs: 1, minInputs: 1, inputLabels: ['Geometry'],
  parms: [P.group(), P.float('dist', 'Distance', 0.1)],
  help: 'Moves points along their normals.',
  cook([src], p, ctx) {
    const g = src.clone();               // never mutate inputs
    // … use p.dist, ctx.frame, ctx.time, ctx.fps, ctx.input(1, otherFrame), ctx.warn('…')
    return g;
  },
});
```

- `defineSop` = `defineNode` with `context: 'sop'` and typed `Geometry[]` inputs. Missing SOP inputs arrive as empty `Geometry`; `minInputs` makes them an error.
- `p` holds evaluated parameters: numbers for float/int, arrays for vectors and colors, booleans for toggles, strings (with `$F`/backticks expanded) for string/path, `Ramp` objects for ramps.
- Caching: a node recooks only when its evaluated parms or its input geometries change. If the output depends on time in a way the parms don't show, set `timeDependent: (p) => true`. Nodes that read external or changing state set `noCache: true`.
- Simulations keep state in `ctx.node.state`. Reset when `JSON.stringify(p) + ctx.scene.version` changes, or when `ctx.frame < state.frame`, then step forward frame by frame. See `popnet` in `src/nodes/sop_core.ts`.
- Multiple outputs: `outputs: 2, outputLabels: [...]`, and `cook` returns an array.
- Child networks: `childContext: 'sop'`, plus `initChildren(node, scene)` to create the default nodes. `ctx.child(idx)` cooks the Output node (or display node) inside. See `subnet`, `solver` and `foreach` in `sop_core.ts`.
- Button parms: `P.button('execute', 'Render')` plus `buttons: { execute: async (node, scene) => {…} }`.
- Other contexts use `defineNode({ context: 'cop', … })`. Each context decides what its cook returns. COP returns an image object, CHOP returns channel data, MAT returns a material description. The core only caches and passes values along. `scene.emptyFor(context)` is `null` for non-SOP contexts, so handle null inputs.
- Icons: `registerIcon(name, '<svg body 24x24>', color)` from `src/ui/icons.ts`. That file imports nothing DOM-specific, so it is safe in node packs. Write your own simple glyphs.
- Shelf tools: `registerShelfTool({ shelf: 'Polygon', label, icon, requires: 'sop/peak', run: (app) => appendToObject(app, 'peak') })` from `src/ui/shelf_registry.ts`. Also available there: `createSop`, `createObj`, `appendToObject` and `currentObject`. Shelf names are in `SHELF_SETS`.
- Parameter expression functions: add to `exprExtensions` in `scene.ts`, e.g. `exprExtensions.chop = (scene, node, frame) => (path) => …`.

### Scene API

`scene.obj` is the `/obj` network. `scene.mgr('mat'|'out'|'img'|'ch'|'tasks'|'stage')` returns the other manager networks. Other entry points:

- Lookup and traversal: `scene.node(path, fromNode?)` (Houdini relative paths, where `..` from a node is its parent network's owner), `scene.walk()`, `scene.objects()`.
- Parameters: `scene.parm(node, name, frame?)`, `scene.setParm(node, name, value)`, `scene.setKey(node, chan, f, v)`.
- Cooking: `scene.cook(node, frame?, outIdx?)`, `scene.objectGeometry(obj, frame?)`, `scene.worldTransform(obj, frame?)` (a three.js `Matrix4`).
- Networks: `net.add(type, { name, x, y, parms })`, `net.connect(src, dst, inputIdx, outIdx?)`, `net.disconnect`, `net.remove`, `net.setDisplay(node)`, `net.displayNode()`, `net.outputNode(i)`.
- Nodes: `node.path()`, `node.def`, `node.flags`, `node.inputConn(i)`, `node.channels`, `node.spare` (spare parms), `node.state`.

## UI (`src/ui`)

- `App` (`src/app.ts`) holds `scene`, `cwd` (the current network), `selection`/`current`, undo, and playback. Panes listen with `app.on('changed'|'selection'|'cwd'|'frame'|'loaded'|'playing'|'status', fn)`, which returns an unsubscribe function.
- After editing call `app.changed()`, which records an undo step. During drags call `app.changed(false)`. Use `app.status(msg, 'info'|'warn'|'error')` for messages and `app.command({id, label, run})` / `app.run(id)` for commands.
- Panes: `registerPane({ id, label, create(host, app) { …; return { dispose, onKey?, onShow? } } })` from `src/ui/panes.ts`. `host` is a flex column. `onKey(e)` receives hotkeys while the pointer is over the pane; return true when handled. Pane ids already used in desktops are `sceneview`, `network`, `parms`, `spreadsheet`, `help`, `renderview`, `compview`, `motionfx`, `animeditor`, `pythonshell`, `treeview`, `perfmon`, `assetbrowser`, `matpalette`, `takes`, `tasks`, `scenegraph`, `scenegraphdetails` and `uvview`. Desktops (`DESKTOPS` in `panes.ts`): Build, Animate, Technical Director, Composite, Lookdev, Solaris.
- Menus: push `(app) => MenuItem[]` into `menuContributions.Render` (or `File`, `Edit`, `Assets`, `Windows`, `Help`) from `src/ui/shell.ts`. Use `showMenu(items, x, y)` for popups and `formDialog(...)` for modal forms.
- Scene View extension: `viewportHooks.geometry.push((geo, ctx) => THREE.Object3D[])` draws extra things such as volumes, in object space. `viewportHooks.material.push((obj, geo, ctx) => THREE.Material | null)`. `viewportHooks.world.push(({ scene, frame, cwd }) => THREE.Object3D[])` adds world-space objects; while the current network is a LOP network (or nested in a LOP node) the Scene View hides /obj and draws only these (the USD stage).
- Scene-level UI data that must be saved goes in `scene.extras[<feature>]` (plain JSON; takes use `extras.takes`).
- UI modules of the feature packs live in `src/ui/ext/<pack>.ts`, imported from `src/ui/panes/extra.ts`.
- Helpers in `dom.ts`: `h(tag, props, ...kids)`, `drag`, `download`, `pickFile`, `isTyping`.
- Styles live in `src/style.css` (lead-owned). Put pane-specific CSS in your own file and import it from your TS (`import './my-pane.css'`); Vite handles it. Use the existing CSS variables (`--bg2`, `--field`, `--accent`, `--sel` …) to match the dark theme.

## Extension points

| Where | What |
|---|---|
| `src/core/fileio.ts` | `geometryReaders` (picked by sniffing the content: file parms hold the file itself, text or a base64 data URL) used by the File SOP; `geometryWriters` (picked by output extension) used by ROP Geometry Output. `fileBytes`, `readGeometryFile`, `writeGeometryFile`. |
| `src/core/scene.ts` | `exprExtensions` (expression functions), `exprLanguages` + `node.exprLang` (per-node expression language; `python` is registered by src/python), `volumeCodecs` (custom volume serialization; sparse VDBs use it), `scene.extras` (plain-JSON scene data for features). Every declared SOP input is passed to `cook`: unconnected ones as an empty Geometry that is stable per node and slot. |
| `src/core/parms.ts` | `P.multi(name, label, template, opts)` multiparm blocks: instance parms use `#` (`r#` → `r1`, `r2` …) and cook code gets `p[name]` as an array of objects. |
| `src/ui/viewport_hooks.ts` | `geometry`, `material`, `world` (stage-style world objects), `pointer` (viewer states: return `{ move, up }` to take a left-button drag; used by the rig animate state), `camera`, `app`. |
| `src/ui/panes/renderview.ts` | `renderViewHooks.show(renderScene, opts)` shows any `RenderScene` in the Render View. |
| `src/app.ts` | `prefs.get / set / onChange / reset` (user preferences), `app.progress(label, fraction)` (status bar progress; `null` clears). The page exposes `window.nf = { app, layout, prefs }`. |
| `src/python/*` | Pyodide (CPython in WebAssembly) loaded on first use; `vite.config.ts` serves `node_modules/pyodide` at `pyodide/` in dev and copies it into builds. Node tests load it from `node_modules`. |

## Rules for feature work

- Edit only the files you own. Shared files (`src/core/*`, `src/app.ts`, `src/ui/shell.ts`, `panes.ts`, `dom.ts`, `menu.ts`, `dialog.ts`, `style.css`, the index files, `package.json`) belong to the lead. If you need a change there, work around it locally or list it in your report.
- Other people are editing other files at the same time. If `tsc` shows errors only in files you don't own, ignore them. Never "fix" someone else's file.
- No new npm dependencies.
- Each feature pack has a test file, `tests/<pack>.test.ts`, with a few focused tests: counts, invariants, determinism. Tests run in Node (no DOM), so node packs must not import DOM-only modules.
- Keep the code small and direct. Comment only the non-obvious *why*. Mark known limits with `// shortcut: <limit>, <when to upgrade>`.
