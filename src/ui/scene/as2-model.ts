import * as THREE from 'three';
import { log } from '../logger';
import { disposeUrdf, loadUrdfModel, setUrdfJoint, type UrdfModel } from './urdf-model';
import type { SceneRobot } from './robot-model';

/** Motor order of rt/lf/lowstate, same as the Go2: FR, FL, RR, RL × hip, thigh, calf. */
const JOINTS = ['FR', 'FL', 'RR', 'RL'].flatMap(leg => ['hip', 'thigh', 'calf'].map(j => `${leg}_${j}_joint`));
/** Body height when standing. The scene frames the robot by its ground position (as for the Go2 model). */
const STAND_HEIGHT = 0.4;

/**
 * As2 for the 3D view: unitree_ros as2_description, coloured. Its origin is the body frame, the one
 * the As2 lidar_driver uses for the voxel map, so the pose goes in unchanged.
 */
export class As2Model implements SceneRobot {
  private group = new THREE.Group();
  private urdf: UrdfModel | null = null;

  constructor(parent: THREE.Object3D) {
    this.group.position.z = STAND_HEIGHT;
    parent.add(this.group);
    loadUrdfModel('/models/as2/as2').then(m => {
      this.urdf = m;
      this.group.add(m.root);
      this.setJoints(JOINTS.map((_, i) => [0, 0.7, -1.4][i % 3]));
      log.scene.info('[as2model] loaded');
    }).catch(e => log.scene.error('[as2model] load failed', e));
  }

  private setJoints(q: number[]): void {
    JOINTS.forEach((name, i) => {
      const j = this.urdf?.joints.get(name);
      if (j && Number.isFinite(q[i])) setUrdfJoint(j, q[i]);
    });
  }

  updateMotorState(motors: Array<{ q: number }>): void {
    if (motors.length >= 12) this.setJoints(motors.slice(0, 12).map(m => m?.q));
  }

  updateOdom(p: { x: number; y: number; z: number }, q: { x: number; y: number; z: number; w: number }): void {
    this.group.position.set(p.x, p.y, p.z);
    this.group.quaternion.set(q.x, q.y, q.z, q.w).normalize();
  }

  /** No spinning part on the model. */
  setRadarSpinning(): void { /* nothing to do */ }

  getPosition(): THREE.Vector3 {
    const p = this.group.position.clone();
    p.z -= STAND_HEIGHT;
    return p;
  }

  getQuaternion(): THREE.Quaternion {
    return this.group.quaternion.clone();
  }

  destroy(): void {
    disposeUrdf(this.group);
  }
}
