# Houdini feature map

This file lists SideFX Houdini's feature areas (as of Houdini 21, August 2025) and how much of each Nodeforge has:

- **Yes**: implemented.
- **Partial**: a simplified version exists. Limits are listed, or marked `// shortcut:` in the code.
- **No**: missing.

Nodeforge is an independent tool. It follows Houdini's workflow and layout, but not its name, logo or icon artwork.

Sources: [What's new in Houdini 21](https://www.sidefx.com/docs/houdini/news/21/index.html), [SideFX H21 overview](https://www.sidefx.com/products/whats-new-in-h21/), [CG Channel: Houdini 21 key features](https://www.cgchannel.com/2025/08/sidefx-just-released-houdini-21-check-out-its-5-key-features/).

Totals: 437 node types (OBJ 6, SOP 238, DOP 19, LOP 22, VOP 55, MAT 3, COP 42, CHOP 29, TOP 19, ROP 4) and 33 example scenes.

## Core architecture

| Houdini | Nodeforge |
|---|---|
| Node hierarchy with paths (`/obj/geo1/box1`), manager networks (`/obj /mat /out /img /ch /stage /tasks`) | Yes |
| Lazy, cached cooking with dirty propagation | Yes. Nodes recook only when their parameters or inputs change. |
| Display / render / bypass / template / lock flags | Yes. Render shares the display flag. Lock freezes the output and saves it with the scene. |
| Subnetworks, Subnet Input / Output nodes | Yes |
| Digital Assets (HDAs): create from a subnet, promoted parameters, Save Node Type, Match Current Definition, asset libraries | Yes. Libraries are embedded in the scene or exported/installed as `.nfhda` files. |
| Geometry model: points, vertices, primitives, detail; attributes and groups on each class | Yes. Point, vertex, primitive and detail attributes; point, vertex and primitive groups; edge groups as detail data. Attribute defaults follow Houdini (`Cd` white, `pscale` 1 …). |
| Packed primitives | Yes. Pack, Unpack, Assemble, Copy to Points "Pack and Instance"; payloads are shared, drawn with GPU instancing and rendered as instances (two-level BVH). No packed disk primitives. |
| HScript expressions (`$F $T $FPS $OS`, `ch()`, `chs()`, `chramp()`, `point()`, `prim()`, `detail()`, `bbox()`, `centroid()`, backtick strings, `$F4`) | Yes. Evaluated as JavaScript. Python expressions per node (Edit › Expression Language). |
| VEX | Yes for wrangles: a VEX compiler (types, vectors, matrices, arrays, functions, `foreach`, 235 built-ins, `@attr` bindings, run over points, vertices, primitives or detail). Not used for shaders. |
| Python and `hou` | Yes. Python 3.14 (CPython in WebAssembly, loaded on first use) with a `hou` module: nodes, parameters, keyframes, geometry (bulk attribute access), vectors and matrices. Python SOP, Python Script TOP, Python Shell, Run Python Script. Python runs on the UI thread. |
| Keyframes and channels (bezier / linear / constant, auto slopes) | Yes |
| Spare parameters, multiparms, promoting parameters, channel references | Yes. Multiparm blocks with instance numbering (`r#`), per-instance channels, insert/remove. No nested multiparms. |
| Ramps (float and color) | Yes |
| Undo / redo | Yes. Scene snapshots; the number of levels is a preference. |
| `.hip` files | Partial. Scenes are JSON (`.nfscene`): Save, Save As, Save with Increment, Open, Open Recent, Merge, autosave with crash recovery. |
| Takes | Partial. Parameter overrides only (experimental); saved with the scene. |

## Contexts

| Context | Nodeforge |
|---|---|
| OBJ | Yes. Geometry, Null, Subnetwork, Camera, Light (point / spot / area / distant / sun), Environment Light. Parenting and transforms are supported. |
| SOP | Yes. 238 node types, listed below. |
| VOP | Yes. Attribute VOP compiles the node graph to fast code. 55 VOP types: math, vector, noise, bind / export, parameter, ramp, logic, Standard Surface, Texture, Material Output, and 16 MaterialX-style shading nodes. |
| DOP | Partial. A DOP Network SOP holds particle DOPs: POP Object / Solver / Source, forces (force, wind, drag, attract, axis force, curve force), kill, color, speed limit, POP Wrangle (VEX), static objects, ground plane, gravity. Vellum, RBD, FLIP, Pyro, MPM, FEM, wire and Ocean solvers are SOP-level nodes, as with Houdini's SOP solvers. |
| MAT | Partial. Principled Shader, Karma Material, and Material Builder (a VOP network compiled to a material, with MaterialX-style nodes and `.mtlx` export/import; the Scene View previews it). |
| ROP | Partial. Karma (PNG or OpenEXR, separate AOV files, CPU or GPU, DOF, motion blur, denoise), ROP Geometry Output (any registered format), glTF and Alembic ROPs; USD and USD Render ROPs in LOPs. |
| COP / Copernicus | Partial. 42 image nodes: SDF shapes, noise (2D / 3D), PNG / JPEG / EXR / HDR input, levels, curves, HSV, color correct, 10 blend modes, alpha operators, blur, sharpen, median, bloom, emboss, normal from height, transforms, crop / tile / flip, distort, chroma key, rasterize geometry, PNG sequence output, Flow Solver. Per-pixel nodes run as fused WebGL2 shaders with a CPU fallback. Everything is RGBA (no separate layer types). |
| CHOP | Partial. 29 nodes: Wave, Noise, Constant, Fetch, Math, Filter, Shift, Lag, Spring, Jiggle, Trigger, Envelope, Stash / Record, Lookup, Count, Expression, Audio File In (WAV, and other formats in the browser), Spectrum, Beat Detect, Resample, Trim, Extend / Cycle, Blend, Merge, Object, Transform, Export (drives parameters through `chop()`). Motion FX View with several channels, zoom and scrubbing. |
| TOP / PDG | Partial. 19 nodes, including a Local Scheduler that cooks work items asynchronously with a parallel-slot limit and cancel, Range Generate, Geometry Import, File Pattern, CSV / JSON, attribute nodes, partitions, Wedge, ROP fetches and Python Script. Task Graph Table with per-item inspection. No farm schedulers or Web Workers. |
| LOP / Solaris (USD) | Partial. 22 LOP types (SOP Import / Create, Sublayer, Reference, Merge, Graft Stages, Transform, Edit, Configure Primitive, Prune, Material Library, Assign Material, Camera, Light, Dome Light, Instancer, Add / Set Variant, Collection, Render Settings, USD ROP, USD Render ROP). A USD-style stage model (layers, strength order, variants, collections), not the real USD library: `.usda` text only, references are flattened, one level of variants. Scene Graph Tree and Details panes, Solaris desktop. |
| KineFX | Partial. Skeleton, Rig Doctor, Rig Pose, IK Chains, Rig Match Pose, Skeleton Blend, Joint Capture Proximity, Bone Deform (linear and dual quaternion), Motion Clip / Motion Clip Evaluate, Character Import (glTF) and FBX Character Import, and a procedural test character with walk / run / idle cycles. No biharmonic capture or full-body IK. |
| APEX rigging, Autorig Builder, motion mixer | Partial. Rig graphs stored with the skeleton (FK, two-bone and FABRIK IK with pole vectors, look-at, spline IK, FK/IK blend, parent / point / orient constraints, math); Autorig Builder for bipeds, Rig Component, Rig Controls, Rig Evaluate; a Rig Animate State with clickable controls and auto-keying; Motion Mixer SOP and pane. No root motion in the mixer. |
| Crowds | Partial. Agent, Crowd Source and Crowd Solver: packed agents with baked clips, steering (goal, wander, separation, obstacles), terrain following, clip switching by speed. No foot planting or ragdolls. |

## SOPs

- **Primitives:** Box (with divisions), Grid, Sphere (UV and geodesic), Tube / cone, Torus, Circle / arc, Line, Curve, Helix, Platonic Solids, Font (built-in stroke font), Test Geometry (teapot), L-System, Metaball, NURBS / Bezier primitives (circle, grid, sphere, tube).
- **Import / utility:**
  - Moving data in and out: File (OBJ, PLY, STL, glTF / GLB, FBX, Houdini `.geo`, Alembic, detected from the content), Alembic (animated samples), Object Merge, Merge, Switch, Null, Output, Split, Python.
  - Network structure: Subnetwork, Solver, For-Each Subnetwork, Time Shift, Trail, File Cache (in memory).
  - Deleting: Blast, Delete.
- **Groups:** Group Create (base pattern, bounding box, normal, expression, combine operations; point, vertex and primitive), Group Expression, Group Promote, Group Delete, Group Edges. Every group field takes Houdini patterns (`0-10:2 name* @P.y>0 !grp ^grp`); edge fields take `p3-4` pairs and edge group names.
- **Attributes:**
  - Creating and editing: Attribute Create, Delete, Rename, Promote (point / vertex / primitive / detail), Transfer, Noise, Randomize, Blur, Remap, Vertex Split.
  - Writing per element: Attribute Wrangle (VEX), Attribute VOP, Python, Color (points, vertices or primitives), Normal (points or vertex normals with a cusp angle), Enumerate, Name, Connectivity, Measure, Curvature, Occlusion.
- **Deform / manipulate:** Transform (with group and shear), Mountain, Bend, Twist, Smooth, Peak, Point Jitter, Relax, Match Size, Ray, Copy and Transform, Copy to Points (optionally packed), Scatter, Sort, Point Deform, Lattice, Delta Mush, Path Deform, Wire Deform.
- **Polygon / topology:**
  - Editing faces: PolyExtrude, PolyBevel (simple), PolyReduce (quadric error metrics), Subdivide (Catmull-Clark), Divide (ear clipping), PolySplit / edge loop, Edge Divide, Dissolve, Knife, Edge Cusp, Quadrangulate, Thicken.
  - Cleanup and orientation: Fuse, Clean, Reverse, Facet, Mirror, Clip (exact splitting), PolyDoctor.
  - Building meshes: Boolean (BSP CSG: union / intersect / subtract), Voronoi Fracture, Convex Hull, Triangulate 2D (Delaunay), Remesh (isotropic), PolyBridge, PolyFill, PolyPath, Voxel Mesh, Tetrahedralize.
- **Packed:** Pack, Unpack, Assemble, Instance by Attribute.
- **Curves and surfaces:** Resample, Carve, Sweep (profiles, scale ramp, twist, caps), Revolve, PolyFrame, PolyWire; NURBS and Bezier curves and surfaces with Convert, Fit, Basis, Refine, Skin and Rails. Spline prims are stored as control hulls plus a `__spline` attribute and drawn smooth.
- **UV:** UV Project, UV Texture, UV Flatten (LSCM), UV Unwrap, UV Layout (island packing), UV Transform, UV Fuse, UV Auto Seam, UV Quick Shade (checker preview), UV Visualize, Auto UV, plus the UV View pane. UVs are vertex attributes by default.
- **Volumes:** Volume, VDB from Polygons, VDB from Particles, Iso Offset, Volume Rasterize Attributes, Convert VDB (surface nets), Volume Blur, VDB Smooth, VDB Smooth SDF, Volume Wrangle (VEX), Volume Mix, Points from Volume, Volume Visualization, VDB Reshape SDF, VDB Combine, VDB Advect, VDB Analysis, VDB Activate, VDB Resample, VDB Prune, VDB Clip, VDB Segment by Connectivity, VDB Fracture, Volume Slice. VDBs are sparse (8³ leaf tiles, saved sparse in scene files); other volumes are dense.
- **Terrain (heightfields):** HeightField, Noise, Mask Noise, Erode (hydraulic and thermal), Slump, Terrace, Blur, Mask Blur, Clip, Remap, Distort, Mask by Feature (slope, height, direction, curvature), Mask Clear, Mask Invert, Layer, Copy Layer, Project, Scatter, Convert, Visualize. Drawn as a lit terrain with the mask in red.
- **Rigging and crowds:** see KineFX, APEX and Crowds above.
- **Game and environment tools (Tools tab):** tree, rock and building generators, lot subdivision, roads, cables, edge damage, LOD create, color gradient, mesh tiler, scatter along curve, make loop, vertex animation textures (VAT) and flow maps.
- **Simulation:**
  - DOP Network (particles, see DOP above) and the simple POP Network SOP.
  - Vellum Constraints and Vellum Solver (XPBD: cloth, hair, softbody, balloon, struts, grains; collisions with input geometry).
  - RBD Configure and RBD Bullet Solver (XPBD rigid bodies with friction, bounce and sleeping).
  - FLIP Solver (FLIP/PIC on a grid), Particle Fluid Surface and Whitewater Solver (foam, spray and bubbles).
  - Pyro Solver (smoke, fire and combustion on a grid).
  - MPM Source, Container, Collider, Solver and Surface (MLS-MPM: snow, sand, jelly, water).
  - FEM: Solid Configure and FEM Solver (XPBD tetrahedral solids with volume preservation, pinning to animation or skeletons); Muscle Configure (fiber activation) and Tissue Solve.
  - Wire Object and Wire Solver (elastic rods: stretch, bend, twist, wind, collisions).
  - Ocean Spectrum and Ocean Evaluate (Phillips / JONSWAP, FFT, chop, cusp).

**Not implemented:** real USD and MaterialX libraries, FBX export, Alembic HDF5 files and Alembic points / curves / cameras, `.bgeo`, solid self-collision, farm schedulers.

## Rendering

| Houdini | Nodeforge |
|---|---|
| Karma XPU | Partial. A WebGL2 GPU path tracer (BVH in float textures, progressive accumulation): GGX, glass, coat, sheen, random-walk subsurface, emission, textures, all light types, HDRI environments with importance sampling, light linking, volumes, points as spheres, curves as tubes, packed instances, displacement, motion blur. The shader compiles only the features a scene uses. |
| Karma CPU | Partial. The same tracer in Web Workers, used as a fallback. |
| Volume rendering | Yes. Fog, smoke and fire (density, flame, temperature) on both engines. |
| AOVs, denoising, depth of field | Partial. Beauty, albedo, normal and depth (separate files from the Karma ROP); an edge-aware à-trous denoiser; DOF from the camera's F-Stop and Focus Distance. |
| Render View / MPlay, IPR | Yes. Render View pane with engine, camera, resolution, samples, AOV and denoise controls, IPR, region render, snapshots with A/B wipe, stats and Save Image. Solaris renders go to the same view. |
| Viewport materials | Yes. Principled and Material Builder materials previewed on the viewport mesh (base color, roughness, metalness, normal, emission), UV checker preview. |
| Flipbook | Yes. WebM capture from the viewport. |

## User interface

| Houdini | Nodeforge |
|---|---|
| Menus, shelf sets with tools, desktops (Build, Animate, Technical Director, Composite, Lookdev, Solaris, plus saved custom desktops), tabbed / split / maximized / floating panes | Yes |
| Preferences, color schemes (Dark, Light, Pro), hotkey editor | Yes |
| Scene View: tumble / pan / zoom, persp / top / front / right, quad view, look through cameras and lights, camera from view, view bookmarks, transform handles (T / R / E) and parameter handles, snapping, radial menus (C, X), display options, shading modes (smooth / flat / wire / hidden line / matcap / X-ray), shadows and ambient occlusion, attribute visualizers, reference images, measure tool, point and prim numbers, normals, ghosted objects, template geometry | Yes |
| Selecting points, edges and primitives in the viewport, which then creates Blast / Dissolve / Transform / Group nodes | Yes |
| Network Editor | Yes. Flags, badges, Tab menu with favorites, recent and fuzzy search, wiring, inserting a node on a wire, cutting wires, network dots, network boxes, sticky notes, node shapes and colors, quick marks, layout and align, path jump menus, cook-time overlay, info window, overview map, copy / paste, VOP-style named ports. |
| Parameter Editor | Yes. Folders (tabs or collapsible), multiparm blocks, ladder and sliders with hard limits, expressions, keyframes, ramps, Lock Parameter, Revert to Default, Copy / Paste Value / Paste Relative Reference, presets per node type, Edit Parameter Interface, promoting parameters, VEX syntax highlighting. |
| Animation Editor (graph editor), playbar with keyframe ticks | Yes |
| Geometry Spreadsheet | Yes. Points, vertices, primitives (including packed), detail, volumes; sortable columns, group columns, filter, CSV copy. |
| Parameter Spreadsheet, Data Tree, Light Linker, Scene Graph Tree / Details, UV View, Motion Mixer | Yes |
| Python Shell | Yes. Python 3.14 with `hou`, completion, history; a JavaScript mode. |
| Tree View, Asset Browser, Performance Monitor, Material Palette, Help Browser (searchable, per-node pages, VEX function list) | Yes |
| Composite View (zoom, float inspector, channels, exposure / gamma, A/B wipe, histogram), Motion FX View, Task Graph Table | Yes |

## Distribution

| | Nodeforge |
|---|---|
| Desktop app | Windows x64 (Electron), installed by an MSI: license, install folder, desktop / Start menu shortcut choices, uninstall from Apps / Programs and Features. Not code-signed. |
| Browser | The same app runs in Chrome or Edge (WebGL2). |
