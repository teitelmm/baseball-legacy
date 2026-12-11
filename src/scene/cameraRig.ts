import * as THREE from 'three';
import { RUBBER_Z, ZONE_CENTER_Y, ZONE_Z } from '../core/constants';
import type { Handedness, Vec3 } from '../core/types';

export type CameraMode = 'batting' | 'pitching' | 'follow' | 'custom';

export interface Shot {
  pos: THREE.Vector3;
  look: THREE.Vector3;
  fov: number;
}

/** Batting, pitching and ball-flight cameras with smooth transitions. */
export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  mode: CameraMode = 'batting';
  private look = new THREE.Vector3();
  private blend = 1;
  private from: Shot | null = null;
  private followTarget = new THREE.Vector3();
  /** Shake "trauma" (0..1): the offset is trauma², so small hits barely move it. */
  private trauma = 0;
  private shakeT = 0;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(40, aspect, 0.1, 8000);
  }

  battingShot(bats: Handedness): Shot {
    // Behind the plate (catcher and umpire are hidden in this view), shaded slightly
    // away from the batter so he doesn't block the zone. Set well back with a longer
    // lens: the pitch's path on screen stays even instead of swooping in at the end.
    // Level with the middle of the strike zone and looking straight out, so a pitch's
    // height on screen lines up with its height in the zone.
    // Aimed straight through the middle of the zone, so it sits in the center of the screen.
    const away = bats === 'R' ? 1 : -1;
    const pos = new THREE.Vector3(away * 1.0, ZONE_CENTER_Y, 17);
    const zoneCenter = new THREE.Vector3(0, ZONE_CENTER_Y, ZONE_Z);
    const look = zoneCenter.clone().sub(pos).normalize().multiplyScalar(60).add(pos);
    return { pos, look, fov: 27 };
  }

  pitchingShot(throws: Handedness): Shot {
    // High behind the mound, over the pitcher's glove side, looking in at the plate.
    const glove = throws === 'R' ? 1 : -1;
    return { pos: new THREE.Vector3(glove * 2.8, 11.2, RUBBER_Z - 24), look: new THREE.Vector3(0, 2.4, 0), fov: 13 };
  }

  private current(): Shot {
    return { pos: this.camera.position.clone(), look: this.look.clone(), fov: this.camera.fov };
  }

  setShot(mode: CameraMode, shot: Shot | null, instant = false): void {
    this.from = instant ? null : this.current();
    this.blend = instant ? 1 : 0;
    this.mode = mode;
    if (shot) this.target = shot;
    if (instant && shot) this.applyShot(shot);
  }

  /** A hard cut to a new shot (broadcast-style: no blend). */
  cut(shot: Shot): void {
    this.setShot('custom', shot, true);
  }

  /** Bump the camera (bat contact, a ball off the wall); stacks up to 1. */
  shake(amount: number): void {
    this.trauma = Math.min(1, this.trauma + amount);
  }

  /** True once a camera transition has finished. */
  get settled(): boolean {
    return this.blend >= 1;
  }

  private target: Shot = { pos: new THREE.Vector3(0, 5, 12), look: new THREE.Vector3(0, 3, -30), fov: 40 };

  private applyShot(s: Shot): void {
    this.camera.position.copy(s.pos);
    this.look.copy(s.look);
    this.camera.fov = s.fov;
    this.camera.lookAt(this.look);
    if (this.trauma > 0.001) {
      // Smooth pseudo-noise, scaled down for long lenses so zoomed shots don't jump.
      const k = this.trauma * this.trauma * Math.min(1, s.fov / 40);
      const t = this.shakeT;
      const n = (f: number, o: number) => Math.sin(t * f + o) * 0.6 + Math.sin(t * f * 2.3 + o * 1.7) * 0.4;
      this.camera.rotateX(n(23, 0.3) * 0.022 * k);
      this.camera.rotateY(n(19, 1.9) * 0.022 * k);
      this.camera.rotateZ(n(17, 4.1) * 0.03 * k);
    }
    this.camera.updateProjectionMatrix();
  }

  /** Continuously steered shot (e.g. behind a fielder). Call every frame. */
  steer(pos: THREE.Vector3, look: THREE.Vector3, fov: number): void {
    if (this.mode !== 'custom') this.setShot('custom', { pos, look, fov });
    else this.target = { pos, look, fov };
  }

  follow(ball: Vec3): void {
    this.followTarget.set(ball.x, ball.y, ball.z);
  }

  update(dt: number): void {
    this.shakeT += dt;
    this.trauma = Math.max(0, this.trauma - dt * 1.6);
    let shot = this.target;
    if (this.mode === 'follow') {
      const b = this.followTarget;
      const dist = Math.hypot(b.x, b.z);
      shot = {
        pos: new THREE.Vector3(b.x * 0.12, 30 + Math.min(40, dist * 0.08), 70),
        look: b.clone(),
        fov: THREE.MathUtils.clamp(55 - dist * 0.075, 24, 55),
      };
    }
    if (this.blend < 1 && this.from) {
      this.blend = Math.min(1, this.blend + dt / 0.6);
      const k = this.blend * this.blend * (3 - 2 * this.blend);
      const s: Shot = {
        pos: this.from.pos.clone().lerp(shot.pos, k),
        look: this.from.look.clone().lerp(shot.look, k),
        fov: THREE.MathUtils.lerp(this.from.fov, shot.fov, k),
      };
      this.applyShot(s);
    } else {
      if (this.mode === 'follow' || this.mode === 'custom') {
        // Ease the look target so fast balls don't jerk the camera.
        const s = { ...shot, look: this.look.clone().lerp(shot.look, Math.min(1, dt * 10)) };
        this.applyShot(s);
      } else {
        this.applyShot(shot);
      }
    }
  }

  resize(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }
}
