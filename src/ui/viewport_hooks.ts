// Extension points for the Scene View, so feature packs can draw extra things without editing the viewport.
import type * as THREE from 'three';
import type { Geometry } from '../core/geometry.ts';
import type { Network, Node, Scene } from '../core/scene.ts';

export type DrawContext = { scene: Scene; obj: Node; frame: number; ghost: boolean };
export type WorldContext = { scene: Scene; frame: number; cwd: Network };

export const viewportHooks = {
  /** Extra objects for a geometry (e.g. volumes). Returned objects are placed in object space. */
  geometry: [] as ((geo: Geometry, ctx: DrawContext) => THREE.Object3D[])[],
  /** Material for an object's mesh (null = default vertex-color material). */
  material: [] as ((obj: Node, geo: Geometry, ctx: DrawContext) => THREE.Material | null)[],
  /**
   * Extra world-space objects drawn every rebuild (e.g. the USD stage). While the current network is a LOP
   * network, /obj objects are hidden and only these are drawn, as in Houdini's Solaris viewport.
   */
  world: [] as ((ctx: WorldContext) => THREE.Object3D[])[],
  /** Perspective camera of the most recently created Scene View (for previews that need the view). */
  camera: null as THREE.PerspectiveCamera | null,
};
