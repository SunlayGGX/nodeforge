# Nodeforge

Nodeforge is a procedural, node-based 3D application modelled on Houdini's workflow and layout. It is written in TypeScript with three.js and runs as a Windows desktop app or in the browser.

It has a hierarchy of node networks: objects, geometry (SOPs), dynamics (DOPs), a USD-style stage (LOPs), VOPs, materials, compositing (COPs), channels (CHOPs), tasks (TOPs) and outputs, 437 node types in all. Parameters take expressions (HScript-style or Python), keyframes and multiparm blocks. Wrangles run real VEX, and real Python 3 (in WebAssembly) drives a `hou` module, the Python SOP and the Python Shell. It includes digital assets, packed primitives with GPU instancing, vertex attributes, NURBS, UV unwrapping, sparse VDBs, heightfield terrain, KineFX-style rigging, APEX-style rig graphs with an animate state, crowds, simulation solvers (POP, Vellum, RBD, FLIP with whitewater, Pyro, MPM, FEM solids and muscles, wires, Ocean), file formats (OBJ, PLY, STL, glTF, FBX, Alembic, Houdini `.geo`), a GPU and CPU path tracer, game-art tools, and a Houdini-like interface with shelves, desktops, radial menus, tabbed and floating panes, preferences, color schemes and a hotkey editor.

It is not affiliated with SideFX and does not use Houdini's name, logo or icons. See [FEATURES.md](FEATURES.md) for what exists and what doesn't, and [ARCHITECTURE.md](ARCHITECTURE.md) for the code layout and how to add nodes.

## Download

- **Windows:** download `Nodeforge-0.0.4-x64.msi` from the [releases page](https://github.com/SunlayGGX/nodeforge/releases) or the [download site](https://sunlayggx.github.io/nodeforge/). The setup wizard asks whether to install only for you (no administrator rights needed) or for everyone, then for the install folder and the shortcuts; uninstall from Settings › Apps. The installer isn't code-signed yet, so SmartScreen may ask you to confirm (More info › Run anyway).
- **Browser:** [run it online](https://sunlayggx.github.io/nodeforge/app/) in Chrome or Edge.

## Run from source

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # engine tests (Node 22.6+ runs .ts directly)
npm run build      # type check + production bundle in dist/
node scripts/check-examples.ts   # cooks every example scene and reports node errors
node scripts/full-app-test.mjs <path to Nodeforge.exe> <out dir>   # 76 functional checks on the desktop app, with screenshots
```

## Build the desktop app and the MSI (Windows)

```bash
dotnet tool install wix --version 5.0.2 --tool-path .tools
.tools/wix extension add WixToolset.UI.wixext/5.0.2 WixToolset.Util.wixext/5.0.2
npm run package:win   # release/Nodeforge-win32-x64 and release/Nodeforge-<version>-x64.msi
npm run site          # release/site: download page + browser build
```

The installer uses WiX Toolset v5 (MS-RL). WiX v6 and later need the Open Source Maintenance Fee EULA, so the build pins v5. Sources are in `installer/` (the wizard adds a Shortcuts page to the standard install-folder dialogs) and `electron/main.cjs` (the desktop shell). `npm run icons` regenerates the icon and installer artwork from `build/icon.svg`.

## Quick tour

- **File › Examples** has 33 scenes to start from: terrain, particle fountain, extrude + subdivide, Vellum cloth, RBD destruction, FLIP tank, FLIP whitewater, ocean, wrangle ripple, DOP particles, MPM snow, grain pile, NURBS surfaces, remesh and bridge, eroded terrain, character walk, crowd, UV unwrap, Solaris stage, autorig and animate, motion mixer, FEM jelly, muscle flex, wires in wind, point deform and lattice, sparse VDB, VDB from particles, procedural texture (COP), audio driven (CHOP), TOP wedge, procedural tree, building generator and game asset tools. You can also load one at startup with `?example=<name>`.
- **Desktops** (top right): Build, Animate, Technical Director, Composite, Lookdev and Solaris, plus your own (Windows › Save Desktop). Edit › Preferences has color schemes (Dark, Light, Pro) and Edit › Hotkeys rebinds commands.
- **Python:** the Python Shell pane runs Python 3 with `hou` (`hou.node('/obj').createNode('geo')`); the `python` SOP edits geometry with `hou.pwd().geometry()`; Edit › Expression Language switches selected nodes to Python expressions. Python loads on first use (about 12 MB).
- **Rigging:** in the "Autorig and animate" example, turn on Edit › Rig Animate State, then click and drag the rig controls in the viewport (keys are set as you drag; K sets keys).
- **Shelves** (top) create objects with a SOP inside, like Houdini's shelf tools. FX shelves add solvers to the selected object.
- **Network view:**
  - Creating and wiring: **Tab** adds a node. Drag between ports to wire; drop a node onto a wire to insert it.
  - Navigating: **Enter** or **I** dives into a node, **U** goes up. Middle-click a node for info.
  - Flags and boxes: **Q** toggles bypass, **R** sets the display flag. **Shift+O** makes a network box, **Shift+P** a sticky note. Hold **Y** and drag to cut wires.
- **Parameters:**
  - Number fields take expressions: `$F`, `ch("../box1/sizex")`, `point("../grid1", 0, "P", 1)`.
  - **Alt+click** a label sets a keyframe. Middle-drag a field opens the value ladder. Right-click a parameter to promote it, reference it or delete its channels.
- **Scene View:**
  - Navigation: **Alt+LMB** (or **Space+LMB**) tumbles, **MMB** pans, **RMB** dollies. In the View tool (**Esc**) a plain left-drag tumbles.
  - Views: **H** homes the view, **F** frames the selection, **Space+1–4** switch to persp / top / front / right, **B** toggles quad view, **D** opens Display Options.
  - Tools: **S** select, **T / R / E** move / rotate / scale, **Enter** shows the handle.
  - Selecting: inside a geometry network, **1–4** pick the object / point / edge / primitive selection mode. Click, Shift or Ctrl, or box-drag to select. **Delete** then appends a Blast node (a Dissolve node for edges), and **T / R / E** append a grouped Transform.
  - Flipbook: the button above the viewport exports a WebM video.
- **Solaris:** dive into `/stage` to see the USD-style stage; the Scene Graph Tree lists its prims. File › Export Stage writes `.usda`.
- **Assets** menu: turn a subnet into a digital asset, save its definition, export or install libraries.
- **Render** menu: the Render View path traces the scene on the GPU (XPU) or CPU, with AOVs, denoising, depth of field and IPR. Karma ROPs in `/out` render sequences to PNG.
- **Python Shell** pane: Python 3 with `hou` (Tab completion, history, multi-line input), plus a JavaScript tab with the same API.

## Wrangle example (VEX)

```c
float d = length(@P);
@P.y += sin(d * 4 - @Frame * 0.2) * 0.1;          // read and write components
@Cd = set(1, fit(@P.y, -0.1, 0.1, 0, 1), 0);       // vectors
f@mask = @ptnum % 2;  s@name = sprintf("piece%d", @ptnum);
i@group_top = @P.y > 0;                            // group membership
int nb[] = nearpoints(1, @P, 0.5, 8);              // query the second input
foreach (int pt; nb) v@N += point(1, "P", pt) - @P;
```

Help › VEX Functions lists the 235 built-ins with their signatures.

**Security:** expressions, Python code (Python SOP, Python expressions, scripts), the shell and old JavaScript-style wrangles run with the app's privileges, the same way Python inside a `.hip` file does. Only open scene files you trust.

## License

MIT, see [LICENSE](LICENSE). Houdini is a trademark of Side Effects Software Inc.; this project is not affiliated with it.
