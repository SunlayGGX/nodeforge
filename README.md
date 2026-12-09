# Nodeforge

Nodeforge is a procedural, node-based 3D application modelled on Houdini's workflow and layout. It runs in the browser and is written in TypeScript with three.js.

It has a hierarchy of node networks: objects, geometry (SOPs), VOPs, materials, compositing, channels, tasks and outputs. Parameters take expressions and keyframes. It also includes a VEX-style wrangle language, digital assets, simulation solvers (Vellum, RBD, FLIP, Pyro, Ocean), a path-traced renderer, and a Houdini-like interface with shelves, tabbed panes and a playbar.

It is not affiliated with SideFX and does not use Houdini's name, logo or icons. See [FEATURES.md](FEATURES.md) for what exists and what doesn't, and [ARCHITECTURE.md](ARCHITECTURE.md) for the code layout and how to add nodes.

## Run

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # engine tests (Node 22.6+ runs .ts directly)
npm run build      # type check + production bundle in dist/
```

## Quick tour

- **File > Examples** has scenes to start from: terrain, particle fountain, extrude + subdivide, Vellum cloth, RBD destruction, FLIP tank, ocean, wrangle ripple. You can also load one at startup with `?example=<name>`.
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
  - Selecting: inside a geometry network, **1–4** pick the object / point / edge / primitive selection mode. Click, Shift or Ctrl, or box-drag to select. **Delete** then appends a Blast node, and **T / R / E** append a grouped Transform.
  - Flipbook: the button above the viewport exports a WebM video.
- **Assets** menu: turn a subnet into a digital asset, save its definition, export or install libraries.
- **Render** menu: the Render View path traces the scene through a camera. Karma ROPs in `/out` render sequences to PNG.
- **Python Shell** pane: a JavaScript console with a `hou`-like API, for example `hou.node('/obj').createNode('geo')`.

## Wrangle example

```js
@P.y += sin(@P.x * 2 + @Frame * 0.1) * 0.2;      // read and write components
@Cd = [1, fit(@P.y, -1, 1, 0, 1), 0];           // assign whole vectors
f@mask = @ptnum % 2;  s@name = "piece" + @ptnum; // typed new attributes
i@group_top = @P.y > 0;                          // group membership
const nb = nearpoints(1, @P, 0.5, 8);            // query the second input
```

**Security:** expressions, wrangles and the shell run real JavaScript with page privileges, the same way Python inside a `.hip` file does. Only open scene files you trust.
