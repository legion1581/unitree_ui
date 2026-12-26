import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

/**
 * A robot drawn from its URDF: a compact JSON kinematic tree
 *   {root, links:{name:[{mesh,xyz,rpy}]}, joints:[…]}
 * plus a meshopt GLB with one node per visual, named after it.
 */

interface UrdfVisual { mesh: string; xyz: number[]; rpy: number[] }
interface UrdfJointSpec {
  name: string; type: string; parent: string; child: string;
  xyz: number[]; rpy: number[]; axis?: number[]; limit?: [number, number];
}
interface UrdfTree { root: string; links: Record<string, UrdfVisual[]>; joints: UrdfJointSpec[] }

export interface UrdfJoint { motion: THREE.Object3D; axis: THREE.Vector3; limit?: [number, number] }
export interface UrdfModel {
  root: THREE.Object3D;
  links: Map<string, THREE.Object3D>;
  joints: Map<string, UrdfJoint>;
}

/** URDF rpy (fixed-axis roll, pitch, yaw) as a three.js rotation. */
function urdfRot(o: THREE.Object3D, xyz: number[], rpy: number[]): void {
  o.position.set(xyz[0], xyz[1], xyz[2]);
  o.quaternion.setFromEuler(new THREE.Euler(rpy[0], rpy[1], rpy[2], 'ZYX'));
}

/** `base` without extension, e.g. '/models/g1/g1_23dof' → .json + .glb. */
export async function loadUrdfModel(base: string): Promise<UrdfModel> {
  const [tree, gltf] = await Promise.all([
    fetch(`${base}.json`).then(r => { if (!r.ok) throw new Error(`json ${r.status}`); return r.json() as Promise<UrdfTree>; }),
    new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(`${base}.glb`),
  ]);
  const links = new Map<string, THREE.Object3D>();
  const joints = new Map<string, UrdfJoint>();
  const linkObj = (name: string): THREE.Object3D => {
    let o = links.get(name);
    if (o) return o;
    o = new THREE.Group(); o.name = name; links.set(name, o);
    for (const v of tree.links[name] ?? []) {
      const src = gltf.scene.getObjectByName(v.mesh);
      if (!src) continue;
      const vis = new THREE.Group(); urdfRot(vis, v.xyz, v.rpy);
      const m = src.clone(true);            // keeps the node's dequantization transform
      m.traverse(c => { if ((c as THREE.Mesh).isMesh) { c.castShadow = true; c.receiveShadow = true; } });
      vis.add(m); o.add(vis);
    }
    return o;
  };
  const root = linkObj(tree.root);
  for (const j of tree.joints) {
    const frame = new THREE.Group(); urdfRot(frame, j.xyz, j.rpy);   // joint origin in the parent link
    const motion = new THREE.Group();                                 // rotated by the joint angle
    frame.add(motion); motion.add(linkObj(j.child));
    linkObj(j.parent).add(frame);
    if (j.type === 'revolute' || j.type === 'continuous') {
      const a = j.axis ?? [1, 0, 0];
      joints.set(j.name, { motion, axis: new THREE.Vector3(a[0], a[1], a[2]).normalize(), limit: j.limit });
    }
  }
  return { root, links, joints };
}

export function setUrdfJoint(j: UrdfJoint, angle: number): void {
  const a = j.limit ? Math.min(j.limit[1], Math.max(j.limit[0], angle)) : angle;
  j.motion.quaternion.setFromAxisAngle(j.axis, a);
}

export function disposeUrdf(root: THREE.Object3D): void {
  root.parent?.remove(root);
  root.traverse(c => {
    const m = c as THREE.Mesh;
    if (m.isMesh) { m.geometry?.dispose(); (Array.isArray(m.material) ? m.material : [m.material]).forEach(x => x?.dispose()); }
  });
}
