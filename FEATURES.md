# Houdini feature map

This file lists SideFX Houdini's feature areas (as of Houdini 21, August 2025) and how much of each Nodeforge has:

- **Yes**: implemented.
- **Partial**: a simplified version exists. Limits are listed, or marked `// shortcut:` in the code.
- **No**: missing.

Nodeforge is an independent tool. It copies Houdini's workflow and layout, but not its name, logo or icon artwork.

Sources: [What's new in Houdini 21](https://www.sidefx.com/docs/houdini/news/21/index.html), [SideFX H21 overview](https://www.sidefx.com/products/whats-new-in-h21/), [CG Channel: Houdini 21 key features](https://www.cgchannel.com/2025/08/sidefx-just-released-houdini-21-check-out-its-5-key-features/).

## Core architecture

| Houdini | Nodeforge |
|---|---|
| Node hierarchy with paths (`/obj/geo1/box1`), manager networks (`/obj /mat /out /img /ch /stage /tasks`) | Yes |
| Lazy, cached cooking with dirty propagation | Yes. Nodes recook only when their parameters or inputs change. |
| Display / render / bypass / template / lock flags | Yes. Render shares the display flag. Lock freezes the output and saves it with the scene. |
| Subnetworks, Subnet Input / Output nodes | Yes |
| Digital Assets (HDAs): create from a subnet, promoted parameters, Save Node Type, Match Current Definition, asset libraries | Yes. Libraries are embedded in the scene or exported/installed as `.nfhda` files. |
| HScript expressions (`$F $T $FPS $OS`, `ch()`, `chs()`, `chramp()`, `point()`, `prim()`, `detail()`, `bbox()`, `centroid()`, backtick strings, `$F4`) | Yes. Expressions are evaluated as JavaScript. |
| Keyframes and channels (bezier / linear / constant, auto slopes) | Yes |
| Spare parameters, promoting parameters, channel references | Yes |
| Ramps (float and color) | Yes |
| Undo / redo | Yes. Scene snapshots, 150 steps. |
| `.hip` files | Partial. Scenes are JSON (`.nfscene`): Save, Save As, Open, Merge, plus autosave. |
| Takes | Partial. Parameter overrides only (experimental), not saved with the scene. |

## Contexts

| Context | Nodeforge |
|---|---|
| OBJ | Yes. Geometry, Null, Subnetwork, Camera, Light (point / spot / area / distant / sun), Environment Light. Parenting and transforms are supported. |
| SOP | Yes. 111 node types, listed below. |
| VOP | Yes. Attribute VOP compiles the node graph to fast code. 36 VOP types: math, vector, noise, bind / export, parameter, ramp, logic. |
| DOP | Partial. Solvers are SOP-level nodes, as with Houdini's SOP Vellum / RBD / Pyro solvers. There is no DOP network. |
| MAT | Partial. Principled Shader and Karma Material, plus the Material SOP. No shader-builder networks. |
| ROP | Partial. Karma (renders PNGs to disk) and ROP Geometry Output (OBJ sequences). |
| COP / Copernicus | Partial. 17 image nodes, including a simple Flow Solver, shown in a Composite View. |
| CHOP | Partial. Wave, Noise, Constant, Fetch, Math, Filter, Shift; `chop()` in expressions; Motion FX View. |
| TOP / PDG | Partial. Wedge, Generic Generator, Attribute Create, ROP Fetch with parameter overrides, Partition, Wait for All, CSV Output. Cooks run synchronously; no farm. |
| LOP / Solaris (USD) | No |
| APEX / KineFX rigging, Autorig Builder, motion mixer | No |

## SOPs

- **Primitives:** Box (with divisions), Grid, Sphere (UV and geodesic), Tube / cone, Torus, Circle / arc, Line, Curve, Helix, Platonic Solids, Font (built-in stroke font), Test Geometry (teapot), L-System, Metaball.
- **Import / utility:**
  - Moving data in and out: File (OBJ), Object Merge, Merge, Switch, Null, Output, Split.
  - Network structure: Subnetwork, Solver, For-Each Subnetwork, Time Shift, Trail, File Cache (in memory).
  - Deleting: Blast, Delete.
- **Groups:** Group Create (base pattern, bounding box, normal, expression, combine operations), Group Expression, Group Promote, Group Delete. Every group field takes Houdini patterns (`0-10:2 name* @P.y>0 !grp ^grp`).
- **Attributes:**
  - Creating and editing: Attribute Create, Delete, Rename, Promote, Transfer, Noise, Randomize, Blur, Remap.
  - Writing per element: Attribute Wrangle (VEX-style), Attribute VOP, Color, Normal, Enumerate, Name, Connectivity, Measure.
- **Deform / manipulate:** Transform (with group and shear), Mountain, Bend, Twist, Smooth, Peak, Point Jitter, Relax, Match Size, Ray, Copy and Transform, Copy to Points, Scatter, Sort.
- **Polygon / topology:**
  - Editing faces: PolyExtrude, PolyBevel (simple), PolyReduce (quadric error metrics), Subdivide (Catmull-Clark), Divide (ear clipping).
  - Cleanup and orientation: Fuse, Clean, Reverse, Facet, Mirror, Clip (exact splitting).
  - Building meshes: Boolean (BSP CSG: union / intersect / subtract), Voronoi Fracture, Convex Hull, Triangulate 2D (Delaunay).
- **Curves:** Resample, Carve, Sweep (profiles, scale ramp, twist, caps), Revolve, PolyFrame, PolyWire.
- **UV:** UV Project, UV Texture (planar / cylindrical / spherical). UVs are point attributes, because there are no vertex attributes yet.
- **Volumes:** Volume, VDB from Polygons, Iso Offset, Volume Rasterize Attributes, Convert VDB (surface nets), Volume Blur, VDB Smooth, Volume Wrangle, Volume Mix, Points from Volume, Volume Visualization. Volumes are dense grids, not sparse VDB.
- **Simulation:**
  - POP Network (simple).
  - Vellum Constraints and Vellum Solver (XPBD: cloth, hair, softbody, balloon, struts; collisions with input geometry).
  - RBD Configure and RBD Bullet Solver (XPBD rigid bodies with friction, bounce and sleeping).
  - FLIP Solver (FLIP/PIC on a grid) and Particle Fluid Surface.
  - Pyro Solver (smoke, fire and combustion on a grid, raymarched in the viewport).
  - Ocean Spectrum and Ocean Evaluate (Phillips / JONSWAP, FFT, chop, cusp).

**Not implemented:** Remesh, Edge Loop / PolySplit tools, UV Unwrap / Flatten / Layout, packed primitives, NURBS / Bézier surfaces, KineFX skeletons, crowds, wires, grains, MPM, the OTiS muscle and tissue solver, terrain heightfields, Labs tools.

## Rendering

| Houdini | Nodeforge |
|---|---|
| Karma CPU / XPU | Partial. A progressive path tracer in Web Workers: BVH, GGX, glass, emission, direct sampling of point / spot / area / distant / sun lights, environment maps (PNG / JPEG), base color and roughness textures, ACES tonemapping. |
| Render View / MPlay | Partial. Render View pane with Save Image. |
| Viewport materials | Yes. Principled parameters previewed on the viewport mesh. |
| Volume rendering | Partial. The viewport raymarches smoke and fire; the path tracer ignores volumes. |
| Flipbook | Yes. WebM capture from the viewport. |

## User interface

| Houdini | Nodeforge |
|---|---|
| Menus, shelf sets with tools, desktops (Build, Animate, Technical Director, Composite, Lookdev), tabbed / split / maximized panes | Yes |
| Scene View: tumble / pan / zoom, persp / top / front / right, quad view, look through cameras, camera from view, transform handles (T / R / E), display options, point and prim numbers, normals, ghosted objects, template geometry | Yes |
| Selecting points and primitives in the viewport, which then creates Blast / Transform / Group nodes | Yes |
| Network Editor | Yes. Flags, badges, Tab menu, wiring, inserting a node on a wire, cutting wires, network boxes, sticky notes, colors, layout, info popup on middle-click, overview map, copy / paste, VOP-style named ports. |
| Parameter Editor | Yes. Folders, ladder (middle-drag), expressions, keyframes, ramps, Edit Parameter Interface, promoting parameters. |
| Animation Editor (graph editor), playbar with keyframe ticks | Yes |
| Geometry Spreadsheet | Yes. Points, primitives, detail, volumes, filter. |
| Python Shell | Partial. A JavaScript REPL with a `hou`-like API. |
| Tree View, Asset Browser, Performance Monitor, Material Palette, Help Browser | Yes |
| Composite View, Motion FX View, Task Graph Table | Yes |
