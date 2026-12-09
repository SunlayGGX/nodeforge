# Houdini feature map

This file lists SideFX Houdini's feature areas (as of Houdini 21, August 2025) and how much of each Nodeforge has:

- **Yes**: implemented.
- **Partial**: a simplified version exists. Limits are listed, or marked `// shortcut:` in the code.
- **No**: missing.

Nodeforge is an independent tool. It follows Houdini's workflow and layout, but not its name, logo or icon artwork.

Sources: [What's new in Houdini 21](https://www.sidefx.com/docs/houdini/news/21/index.html), [SideFX H21 overview](https://www.sidefx.com/products/whats-new-in-h21/), [CG Channel: Houdini 21 key features](https://www.cgchannel.com/2025/08/sidefx-just-released-houdini-21-check-out-its-5-key-features/).

Totals in 0.0.1: 314 node types (OBJ 6, SOP 190, DOP 19, LOP 22, VOP 39, MAT 3, COP 17, CHOP 9, TOP 7, ROP 2) and 19 example scenes.

## Core architecture

| Houdini | Nodeforge |
|---|---|
| Node hierarchy with paths (`/obj/geo1/box1`), manager networks (`/obj /mat /out /img /ch /stage /tasks`) | Yes |
| Lazy, cached cooking with dirty propagation | Yes. Nodes recook only when their parameters or inputs change. |
| Display / render / bypass / template / lock flags | Yes. Render shares the display flag. Lock freezes the output and saves it with the scene. |
| Subnetworks, Subnet Input / Output nodes | Yes |
| Digital Assets (HDAs): create from a subnet, promoted parameters, Save Node Type, Match Current Definition, asset libraries | Yes. Libraries are embedded in the scene or exported/installed as `.nfhda` files. |
| Geometry model: points, vertices, primitives, detail; attributes and groups on each class | Yes. Point, vertex, primitive and detail attributes; point, vertex and primitive groups; edge groups as detail data. Attribute defaults follow Houdini (`Cd` white, `pscale` 1 …). |
| Packed primitives | Partial. Pack, Unpack, Assemble, Copy to Points "Pack and Instance"; payloads are shared. The viewport draws them by unpacking (no GPU instancing yet). No packed disk or packed fragment primitives. |
| HScript expressions (`$F $T $FPS $OS`, `ch()`, `chs()`, `chramp()`, `point()`, `prim()`, `detail()`, `bbox()`, `centroid()`, backtick strings, `$F4`) | Yes. Expressions are evaluated as JavaScript. |
| VEX | Yes for wrangles: a real VEX compiler (types, vectors, matrices, arrays, functions, `foreach`, 235 built-ins, `@attr` bindings, run over points, vertices, primitives or detail). Not used for shaders. |
| Keyframes and channels (bezier / linear / constant, auto slopes) | Yes |
| Spare parameters, promoting parameters, channel references | Yes |
| Ramps (float and color) | Yes |
| Undo / redo | Yes. Scene snapshots, 150 steps. |
| `.hip` files | Partial. Scenes are JSON (`.nfscene`): Save, Save As, Open, Merge, plus autosave. |
| Takes | Partial. Parameter overrides only (experimental); saved with the scene. |

## Contexts

| Context | Nodeforge |
|---|---|
| OBJ | Yes. Geometry, Null, Subnetwork, Camera, Light (point / spot / area / distant / sun), Environment Light. Parenting and transforms are supported. |
| SOP | Yes. 190 node types, listed below. |
| VOP | Yes. Attribute VOP compiles the node graph to fast code. 39 VOP types: math, vector, noise, bind / export, parameter, ramp, logic, Standard Surface, Texture, Material Output. |
| DOP | Partial. A DOP Network SOP holds particle DOPs: POP Object / Solver / Source, forces (force, wind, drag, attract, axis force, curve force), kill, color, speed limit, POP Wrangle (VEX), static objects, ground plane, gravity. Vellum, RBD, FLIP, Pyro, MPM and Ocean solvers are SOP-level nodes, as with Houdini's SOP solvers. |
| MAT | Partial. Principled Shader, Karma Material, and Material Builder (a VOP network compiled to a material; uv-varying inputs are baked to textures). No MaterialX. |
| ROP | Partial. Karma (PNG sequences to disk, CPU or GPU engine, DOF, denoise) and ROP Geometry Output (OBJ sequences); USD Render and USD ROPs in LOPs. |
| COP / Copernicus | Partial. 17 image nodes, including a simple Flow Solver, shown in a Composite View. |
| CHOP | Partial. Wave, Noise, Constant, Fetch, Math, Filter, Shift; `chop()` in expressions; Motion FX View. |
| TOP / PDG | Partial. Wedge, Generic Generator, Attribute Create, ROP Fetch with parameter overrides, Partition, Wait for All, CSV Output. Cooks run synchronously; no farm. |
| LOP / Solaris (USD) | Partial. 22 LOP types: SOP Import / Create, Sublayer, Reference, Merge, Graft Stages, Transform, Edit, Configure Primitive, Prune, Material Library, Assign Material, Camera, Light, Dome Light, Instancer, Add / Set Variant, Collection, Render Settings, USD ROP (`.usda` export), USD Render ROP. A USD-style stage model (layers, strength order, variants, collections), not the real USD library: `.usda` text only, references are flattened, one level of variants. Scene Graph Tree and Details panes, Solaris desktop. |
| KineFX | Partial. Skeleton, Rig Doctor, Rig Pose, IK Chains (two-bone), Rig Match Pose, Skeleton Blend, Joint Capture Proximity, Bone Deform (linear and dual quaternion), Motion Clip / Motion Clip Evaluate, Character Import (glTF), and a procedural test character with walk / run / idle cycles. No biharmonic capture, no full-body IK, no FBX. |
| Crowds | Partial. Agent, Crowd Source and Crowd Solver: packed agents with baked clips, steering (goal, wander, separation, obstacles), terrain following, clip switching by speed. No foot planting or ragdolls. |
| APEX rigging, Autorig Builder, motion mixer | No |

## SOPs

- **Primitives:** Box (with divisions), Grid, Sphere (UV and geodesic), Tube / cone, Torus, Circle / arc, Line, Curve, Helix, Platonic Solids, Font (built-in stroke font), Test Geometry (teapot), L-System, Metaball, NURBS / Bezier primitives (circle, grid, sphere, tube).
- **Import / utility:**
  - Moving data in and out: File (OBJ), Object Merge, Merge, Switch, Null, Output, Split.
  - Network structure: Subnetwork, Solver, For-Each Subnetwork, Time Shift, Trail, File Cache (in memory).
  - Deleting: Blast, Delete.
- **Groups:** Group Create (base pattern, bounding box, normal, expression, combine operations; point, vertex and primitive), Group Expression, Group Promote, Group Delete, Group Edges. Every group field takes Houdini patterns (`0-10:2 name* @P.y>0 !grp ^grp`); edge fields take `p3-4` pairs and edge group names.
- **Attributes:**
  - Creating and editing: Attribute Create, Delete, Rename, Promote (point / vertex / primitive / detail), Transfer, Noise, Randomize, Blur, Remap, Vertex Split.
  - Writing per element: Attribute Wrangle (VEX), Attribute VOP, Color, Normal (points or vertex normals with a cusp angle), Enumerate, Name, Connectivity, Measure.
- **Deform / manipulate:** Transform (with group and shear), Mountain, Bend, Twist, Smooth, Peak, Point Jitter, Relax, Match Size, Ray, Copy and Transform, Copy to Points (optionally packed), Scatter, Sort.
- **Polygon / topology:**
  - Editing faces: PolyExtrude, PolyBevel (simple), PolyReduce (quadric error metrics), Subdivide (Catmull-Clark), Divide (ear clipping), PolySplit / edge loop, Edge Divide, Dissolve, Knife, Edge Cusp.
  - Cleanup and orientation: Fuse, Clean, Reverse, Facet, Mirror, Clip (exact splitting), PolyDoctor.
  - Building meshes: Boolean (BSP CSG: union / intersect / subtract), Voronoi Fracture, Convex Hull, Triangulate 2D (Delaunay), Remesh (isotropic), PolyBridge, PolyFill, PolyPath.
- **Packed:** Pack, Unpack, Assemble.
- **Curves and surfaces:** Resample, Carve, Sweep (profiles, scale ramp, twist, caps), Revolve, PolyFrame, PolyWire; NURBS and Bezier curves and surfaces with Convert, Fit, Basis, Refine, Skin and Rails. Spline prims are stored as control hulls plus a `__spline` attribute and drawn smooth.
- **UV:** UV Project, UV Texture, UV Flatten (LSCM), UV Unwrap, UV Layout (island packing), UV Transform, UV Fuse, UV Auto Seam, UV Quick Shade (checker preview), UV Visualize, plus the UV View pane. UVs are vertex attributes by default.
- **Volumes:** Volume, VDB from Polygons, Iso Offset, Volume Rasterize Attributes, Convert VDB (surface nets), Volume Blur, VDB Smooth, Volume Wrangle (VEX), Volume Mix, Points from Volume, Volume Visualization, VDB Reshape SDF, VDB Combine, VDB Advect, VDB Analysis, VDB Activate, Volume Slice. Volumes are dense grids, not sparse VDB.
- **Terrain (heightfields):** HeightField, Noise, Mask Noise, Erode (hydraulic and thermal), Slump, Terrace, Blur, Mask Blur, Clip, Remap, Distort, Mask by Feature (slope, height, direction, curvature), Mask Clear, Mask Invert, Layer, Copy Layer, Project, Scatter, Convert, Visualize. Drawn as a lit terrain with the mask in red.
- **Rigging and crowds:** see KineFX and Crowds above (15 SOPs).
- **Simulation:**
  - DOP Network (particles, see DOP above) and the simple POP Network SOP.
  - Vellum Constraints and Vellum Solver (XPBD: cloth, hair, softbody, balloon, struts, grains; collisions with input geometry).
  - RBD Configure and RBD Bullet Solver (XPBD rigid bodies with friction, bounce and sleeping).
  - FLIP Solver (FLIP/PIC on a grid), Particle Fluid Surface and Whitewater Solver (foam, spray and bubbles).
  - Pyro Solver (smoke, fire and combustion on a grid).
  - MPM Source, Container, Collider, Solver and Surface (MLS-MPM: snow, sand, jelly, water).
  - Ocean Spectrum and Ocean Evaluate (Phillips / JONSWAP, FFT, chop, cusp).

**Not implemented:** APEX, the OTiS muscle and tissue solver, wire solver, sparse VDB, real USD and MaterialX libraries, Python (the shell runs JavaScript), FBX and Alembic I/O, Labs tools.

## Rendering

| Houdini | Nodeforge |
|---|---|
| Karma XPU | Partial. A WebGL2 GPU path tracer (BVH in float textures, progressive accumulation): GGX, glass, emission, textures, all light types, environment maps, volumes. Up to about 450K triangles. |
| Karma CPU | Partial. The same tracer in Web Workers, used as a fallback. |
| Volume rendering | Yes. Fog, smoke and fire (density, flame, temperature) on both engines. |
| AOVs, denoising, depth of field | Partial. Beauty, albedo, normal and depth; an edge-aware à-trous denoiser; DOF from the camera's F-Stop and Focus Distance. No motion blur. |
| Render View / MPlay, IPR | Yes. Render View pane with engine, camera, resolution, samples, AOV and denoise controls, IPR (re-render on change) and Save Image. |
| Viewport materials | Yes. Principled parameters previewed on the viewport mesh, UV checker preview. |
| Flipbook | Yes. WebM capture from the viewport. |

## User interface

| Houdini | Nodeforge |
|---|---|
| Menus, shelf sets with tools, desktops (Build, Animate, Technical Director, Composite, Lookdev, Solaris), tabbed / split / maximized panes | Yes |
| Scene View: tumble / pan / zoom, persp / top / front / right, quad view, look through cameras, camera from view, transform handles (T / R / E), display options, point and prim numbers, normals, ghosted objects, template geometry | Yes |
| Selecting points, edges and primitives in the viewport, which then creates Blast / Dissolve / Transform / Group nodes | Yes |
| Network Editor | Yes. Flags, badges, Tab menu, wiring, inserting a node on a wire, cutting wires, network boxes, sticky notes, colors, layout, info popup on middle-click, overview map, copy / paste, VOP-style named ports. |
| Parameter Editor | Yes. Folders, ladder (middle-drag), expressions, keyframes, ramps, Edit Parameter Interface, promoting parameters, VEX syntax highlighting. |
| Animation Editor (graph editor), playbar with keyframe ticks | Yes |
| Geometry Spreadsheet | Yes. Points, vertices, primitives (including packed), detail, volumes, filter. |
| Scene Graph Tree / Details, UV View | Yes |
| Python Shell | Partial. A JavaScript REPL with a `hou`-like API. |
| Tree View, Asset Browser, Performance Monitor, Material Palette, Help Browser (with a VEX function list) | Yes |
| Composite View, Motion FX View, Task Graph Table | Yes |

## Distribution

| | Nodeforge |
|---|---|
| Desktop app | Windows x64 (Electron), installed by an MSI: license, install folder, desktop / Start menu shortcut choices, uninstall from Apps / Programs and Features. Not code-signed. |
| Browser | The same app runs in Chrome or Edge (WebGL2). |
