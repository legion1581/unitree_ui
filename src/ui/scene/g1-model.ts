import * as THREE from 'three';
import { log } from '../logger';
import { disposeUrdf, loadUrdfModel, setUrdfJoint, type UrdfJoint } from './urdf-model';

/**
 * G1 robot model for the SLAM view — the same model the Explorer app's /newSlam page
 * draws: the g1_23dof URDF with the meshes of its g1_description/lib.glb. The assets
 * under /models/g1/ are a slimmed copy (only the 23-DOF meshes, simplified + meshopt):
 *   g1_23dof.json  URDF kinematic tree {root, links:{name:[{mesh,xyz,rpy}]}, joints:[…]}
 *   g1_23dof.glb   one mesh node per URDF visual, named after its STL file
 *
 * Unlike the app (which fakes the legs with IK from the SLAM pose) the joints follow
 * the robot's real angles from rt/lf/lowstate when they arrive; until then it stands
 * in the app's idle pose. The lower foot is planted on z = 0 (the SLAM view's floor).
 */

/** lowstate motor_state slot of each joint (G1 29-slot order; 23-DOF leaves 13/14/20/21/27/28 unused). */
const LOWSTATE_SLOT: Record<string, number> = {
  left_hip_pitch_joint: 0, left_hip_roll_joint: 1, left_hip_yaw_joint: 2, left_knee_joint: 3,
  left_ankle_pitch_joint: 4, left_ankle_roll_joint: 5,
  right_hip_pitch_joint: 6, right_hip_roll_joint: 7, right_hip_yaw_joint: 8, right_knee_joint: 9,
  right_ankle_pitch_joint: 10, right_ankle_roll_joint: 11,
  waist_yaw_joint: 12, waist_roll_joint: 13, waist_pitch_joint: 14,
  left_shoulder_pitch_joint: 15, left_shoulder_roll_joint: 16, left_shoulder_yaw_joint: 17,
  left_elbow_joint: 18, left_wrist_roll_joint: 19, left_wrist_pitch_joint: 20, left_wrist_yaw_joint: 21,
  right_shoulder_pitch_joint: 22, right_shoulder_roll_joint: 23, right_shoulder_yaw_joint: 24,
  right_elbow_joint: 25, right_wrist_roll_joint: 26, right_wrist_pitch_joint: 27, right_wrist_yaw_joint: 28,
};

/** Idle pose: legs in the stock stand, arms as the Explorer SLAM page sets them. */
const IDLE_POSE: Record<string, number> = {
  left_hip_pitch_joint: -0.1, left_knee_joint: 0.3, left_ankle_pitch_joint: -0.2,
  right_hip_pitch_joint: -0.1, right_knee_joint: 0.3, right_ankle_pitch_joint: -0.2,
  left_shoulder_pitch_joint: 0.2, left_shoulder_roll_joint: 0.15, left_elbow_joint: 1,
  right_shoulder_pitch_joint: 0.2, right_shoulder_roll_joint: -0.15, right_elbow_joint: 1,
};

const FEET = ['left_ankle_roll_link', 'right_ankle_roll_link'];
/** lowstate older than this → back to the idle pose (robot stopped publishing). */
const STALE_MS = 1500;

export class G1Model {
  /** Placed by the SLAM scene at the robot's ground position + yaw. */
  readonly group = new THREE.Group();
  /** Lifted so the lower foot touches z = 0. */
  private body = new THREE.Group();
  private joints = new Map<string, UrdfJoint>();
  private links = new Map<string, THREE.Object3D>();
  /** Bottom corners of each foot mesh, in its link frame. */
  private soles: Array<{ link: THREE.Object3D; pts: THREE.Vector3[] }> = [];
  private lastLowstate = 0;
  private ready = false;
  private tmp = new THREE.Vector3();
  private inv = new THREE.Matrix4();

  constructor(parent: THREE.Object3D) {
    this.group.add(this.body);
    parent.add(this.group);
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const m = await loadUrdfModel('/models/g1/g1_23dof');
      this.joints = m.joints; this.links = m.links;
      this.body.add(m.root);
      this.findSoles();
      this.ready = true;
      this.applyPose(IDLE_POSE);
      log.scene.info('[g1model] loaded');
    } catch (e) {
      log.scene.error('[g1model] load failed', e);
    }
  }

  private findSoles(): void {
    // Foot soles: the 4 bottom corners of each ankle_roll mesh's box, in the link frame.
    this.body.updateMatrixWorld(true);
    for (const name of FEET) {
      const link = this.links.get(name);
      if (!link) continue;
      const box = new THREE.Box3();
      this.inv.copy(link.matrixWorld).invert();
      link.traverse(c => {
        const g = (c as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
        if (!(c as THREE.Mesh).isMesh || !g) return;
        if (!g.boundingBox) g.computeBoundingBox();
        const m = new THREE.Matrix4().multiplyMatrices(this.inv, c.matrixWorld);
        box.union(g.boundingBox!.clone().applyMatrix4(m));
      });
      if (box.isEmpty()) continue;
      const z = box.min.z;
      this.soles.push({ link, pts: [
        new THREE.Vector3(box.min.x, box.min.y, z), new THREE.Vector3(box.max.x, box.min.y, z),
        new THREE.Vector3(box.min.x, box.max.y, z), new THREE.Vector3(box.max.x, box.max.y, z),
      ] });
    }
  }

  private applyPose(q: Record<string, number>): void {
    for (const [name, j] of this.joints) {
      setUrdfJoint(j, q[name] ?? 0);
    }
    this.plant();
  }

  /** Lift the body so the lowest sole corner sits on the group's z = 0. */
  private plant(): void {
    if (!this.soles.length) return;
    this.body.position.z = 0;
    this.group.updateMatrixWorld(true);
    this.inv.copy(this.group.matrixWorld).invert();
    let minZ = Infinity;
    for (const s of this.soles) for (const p of s.pts) {
      this.tmp.copy(p).applyMatrix4(s.link.matrixWorld).applyMatrix4(this.inv);
      minZ = Math.min(minZ, this.tmp.z);
    }
    if (Number.isFinite(minZ)) this.body.position.z = -minZ;
  }

  /** Real joint angles from rt/lf/lowstate motor_state (29-slot G1 order). */
  updateMotorState(motors: Array<{ q: number }>): void {
    if (!this.ready || !Array.isArray(motors) || motors.length < 12) return;
    this.lastLowstate = performance.now();
    const q: Record<string, number> = {};
    for (const name of this.joints.keys()) {
      const i = LOWSTATE_SLOT[name];
      const v = i !== undefined ? motors[i]?.q : undefined;
      q[name] = typeof v === 'number' && Number.isFinite(v) ? v : (IDLE_POSE[name] ?? 0);
    }
    this.applyPose(q);
  }

  /** Call once per frame: falls back to the idle pose when lowstate stops. */
  tick(): void {
    if (this.ready && this.lastLowstate && performance.now() - this.lastLowstate > STALE_MS) {
      this.lastLowstate = 0;
      this.applyPose(IDLE_POSE);
    }
  }

  dispose(): void {
    disposeUrdf(this.group);
  }
}
