import * as THREE from 'three';
import { CATCHER_Z, MOUND_HEIGHT, RUBBER_Z } from '../core/constants';
import type { FieldPosition, Handedness, TeamColors } from '../core/types';
import { FIELD_POSITIONS } from '../core/types';
import { BASES, FIELD_SPOTS, type XZ } from '../sim/field';
import { basePos, type PlaySim } from '../sim/playSim';
import type { Vec3 } from '../core/types';
import {
  BATTER_STANCE,
  catcherPose,
  divePose,
  slidePose,
  STAND_POSE,
  umpireCallPose,
  type UmpireCall,
  fielderReadyPose,
  LEADOFF_POSE,
  pickupPose,
  pitcherSetPose,
  reachPose,
  runPose,
  throwPose,
  transferPose,
  UMPIRE_POSE,
} from './animations';
import type { PlayerProfile } from '../sim/profile';
import { blendPose, Humanoid, type Appearance, type Pose } from './humanoid';

export const BATTER_OFFSET = 2.6; // ft from the plate center to the batter's root
export const CATCHER_ROOT_Z = CATCHER_Z + 1.0;

const UMPIRE: Appearance = { jersey: '#1b2230', pants: '#59606b', skin: '#e0b48f', cap: '#111111' };
const SKINS = ['#c68d62', '#8d5a3b', '#e0b48f', '#a86f4c', '#f0c8a0', '#6b4430'];

const HAIRS: Array<Appearance['hair']> = ['short', 'buzz', 'short', 'curly', 'none', 'short', 'long'];
const FACIAL: Array<Appearance['facialHair']> = ['none', 'none', 'stubble', 'beard', 'none', 'goatee', 'mustache'];

/** A generic player for a team: varied skin, hair and build, with a number on the back. */
export function teamAppearance(c: TeamColors, i = 0): Appearance {
  return {
    jersey: c.jersey,
    pants: c.pants,
    cap: c.cap,
    undershirt: c.accent,
    pinstripes: c.pinstripes,
    logo: c.logo,
    skin: SKINS[i % SKINS.length],
    hair: HAIRS[i % HAIRS.length],
    facialHair: FACIAL[(i * 3) % FACIAL.length],
    build: i % 4 === 3 ? 'stocky' : i % 5 === 1 ? 'slim' : 'athletic',
    heightIn: 70 + ((i * 5) % 8),
    number: [2, 5, 8, 11, 17, 22, 24, 27, 31, 34, 44, 51][i % 12],
  };
}

/** Your player's look (from the player creator). */
export function profileLook(p: PlayerProfile): Partial<Appearance> {
  const a = p.appearance;
  return {
    skin: a.skin,
    hair: a.hair,
    hairColor: a.hairColor,
    facialHair: a.facialHair,
    build: a.build,
    heightIn: a.heightIn,
    eyeBlack: a.eyeBlack,
    batColor: a.batColor,
    gloveColor: a.gloveColor,
    number: p.number,
    backName: p.lastName,
  };
}

function moundY(x: number, z: number): number {
  const d = Math.hypot(x, z - (RUBBER_Z + 1.5));
  return d < 3 ? MOUND_HEIGHT : d < 9 ? MOUND_HEIGHT * (1 - (d - 3) / 6) : 0;
}

interface Mover {
  model: Humanoid;
  phase: number;
  lastX: number;
  lastZ: number;
  throwAt: number;
  /** 0 = relaxed between pitches, 1 = crouched and ready (eased). */
  ready: number;
  /** Current animation (run, reach, throw...) and the pose it's blending out of. */
  anim?: string;
  from?: Pose | null;
  last?: Pose | null;
  changeAt?: number;
  /** Sliding into a base until this sim time. */
  slideUntil?: number;
}

/** Seconds to blend from one animation into the next. */
const BLEND_S = 0.16;

/** Show a pose, easing in from the previous animation when it changes (no snapping). */
function show(m: Mover, anim: string, target: Pose, t: number): void {
  // A replay restarts the clock: don't hold a blend that "starts in the future".
  if (m.changeAt !== undefined && t < m.changeAt) m.changeAt = t - BLEND_S;
  if (m.anim !== anim) {
    m.from = m.last ?? null;
    m.anim = anim;
    m.changeAt = t;
  }
  const k = (t - (m.changeAt ?? t)) / BLEND_S;
  const p = k < 1 && m.from ? blendPose(m.from, target, k) : target;
  m.last = p;
  m.model.apply(p);
}

const tmpBall = new THREE.Vector3();

/**
 * Every player on the field: nine fielders (pitcher and catcher included), the batter,
 * up to four runners, and the umpire. Pitch-by-pitch poses are set by the at-bat code;
 * during a play, `applyPlay()` moves everyone from the play simulation.
 */
export class FieldActors {
  readonly group = new THREE.Group();
  readonly fielders = new Map<FieldPosition, Mover>();
  batter!: Humanoid;
  readonly umpire: Humanoid;
  private runners: Mover[] = [];
  private offense: TeamColors;
  private defense: TeamColors;
  private batterBats: Handedness = 'R';
  private pitcherKey = 'R|';
  private pitcherThrows: Handedness = 'R';
  /** Dust kicked up by a slide (set by the session that owns the effects). */
  onDust: ((p: Vec3, power: number, dir: { x: number; z: number }) => void) | null = null;
  /** The batter, once he's dropped the bat and is running. */
  private batterRun: Mover | null = null;
  private batterHome = new THREE.Vector3();
  private batterYaw = 0;
  /** The bat he drops (or flips) when he takes off. */
  private droppedBat: THREE.Group | null = null;
  private batVel = new THREE.Vector3();
  private batSpin = new THREE.Vector3();
  private batBounces = 0;
  /** Which runner model each sim runner uses (by the base he started on). */
  private runnerModels = new WeakMap<PlaySim, Map<string, number>>();
  private umpCall: { kind: UmpireCall; at: number | null } | null = null;

  constructor(scene: THREE.Scene, offense: TeamColors, defense: TeamColors) {
    this.offense = offense;
    this.defense = defense;
    scene.add(this.group);
    this.umpire = new Humanoid(UMPIRE);
    this.umpire.root.position.set(0, 0, CATCHER_ROOT_Z + 2.2);
    this.umpire.root.rotation.y = Math.PI;
    this.umpire.apply(UMPIRE_POSE);
    this.group.add(this.umpire.root);
    this.buildDefense();
    this.buildRunners();
    this.setBatter('R');
  }

  dispose(scene: THREE.Scene): void {
    scene.remove(this.group);
  }

  get pitcher(): Humanoid {
    return this.fielders.get('P')!.model;
  }

  get catcher(): Humanoid {
    return this.fielders.get('C')!.model;
  }

  setTeams(offense: TeamColors, defense: TeamColors): void {
    const changedD = offense !== this.offense || defense !== this.defense;
    this.offense = offense;
    this.defense = defense;
    if (!changedD) return;
    this.buildDefense();
    this.buildRunners();
    this.setBatter(this.batterBats);
  }

  private buildDefense(): void {
    this.pitcherKey = `${this.pitcherThrows}|`;
    for (const m of this.fielders.values()) this.group.remove(m.model.root);
    this.fielders.clear();
    FIELD_POSITIONS.forEach((pos, i) => {
      const lefty = pos === 'P' && this.pitcherThrows === 'L';
      const model = new Humanoid({ ...teamAppearance(this.defense, i), gloveHand: 'L' }, { mirrored: lefty });
      this.group.add(model.root);
      this.fielders.set(pos, { model, phase: i, lastX: 0, lastZ: 0, throwAt: -1, ready: 0 });
    });
    this.resetDefense();
  }

  private buildRunners(): void {
    for (const r of this.runners) this.group.remove(r.model.root);
    this.runners = [];
    for (let i = 0; i < 4; i++) {
      const model = new Humanoid({ ...teamAppearance(this.offense, i + 3), gloveHand: null });
      model.root.visible = false;
      this.group.add(model.root);
      this.runners.push({ model, phase: 0, lastX: 0, lastZ: 0, throwAt: -1, ready: 0 });
    }
  }

  /** Set who's pitching (handedness and, for you, your look). */
  setPitcherHand(throws: Handedness, look: Partial<Appearance> | null = null): void {
    const key = `${throws}|${look ? JSON.stringify(look) : ''}`;
    if (key === this.pitcherKey) return;
    this.pitcherKey = key;
    this.pitcherThrows = throws;
    const old = this.fielders.get('P')!;
    this.group.remove(old.model.root);
    const model = new Humanoid({ ...teamAppearance(this.defense, 0), ...look, gloveHand: 'L' }, { mirrored: throws === 'L' });
    this.group.add(model.root);
    this.fielders.set('P', { model, phase: 0, lastX: 0, lastZ: 0, throwAt: -1, ready: 0 });
    this.resetDefense();
  }

  /** Give one fielder a specific look (your outfielder). */
  setFielderLook(pos: FieldPosition, look: Partial<Appearance>): void {
    const old = this.fielders.get(pos)!;
    this.group.remove(old.model.root);
    const i = FIELD_POSITIONS.indexOf(pos);
    const model = new Humanoid({ ...teamAppearance(this.defense, i), ...look, gloveHand: 'L' });
    this.group.add(model.root);
    this.fielders.set(pos, { model, phase: i, lastX: 0, lastZ: 0, throwAt: -1, ready: 0 });
    this.resetDefense();
  }

  setBatter(bats: Handedness, index = 0, look: Partial<Appearance> | null = null): void {
    if (this.batter) this.group.remove(this.batter.root);
    this.batterBats = bats;
    const lefty = bats === 'L';
    this.batter = new Humanoid({ ...teamAppearance(this.offense, index), ...look, gloveHand: null }, { bat: true, mirrored: lefty });
    this.batter.root.position.set(lefty ? BATTER_OFFSET : -BATTER_OFFSET, 0, -0.4);
    this.batter.root.rotation.y = lefty ? -Math.PI / 2 : Math.PI / 2;
    this.batter.apply(BATTER_STANCE);
    this.group.add(this.batter.root);
    this.batterHome.copy(this.batter.root.position);
    this.batterYaw = this.batter.root.rotation.y;
    if (this.droppedBat) this.group.remove(this.droppedBat);
    this.droppedBat = this.batter.bat ? this.batter.bat.clone() : null;
    if (this.droppedBat) {
      this.droppedBat.visible = false;
      this.group.add(this.droppedBat);
    }
    this.batterRun = null;
  }

  /** The batter back in the box with his bat (after a ball in play). */
  resetBatter(): void {
    const b = this.batter;
    b.root.position.copy(this.batterHome);
    b.root.rotation.set(0, this.batterYaw, 0);
    b.root.visible = true;
    if (b.bat) b.bat.visible = true;
    if (this.droppedBat) this.droppedBat.visible = false;
    this.batterRun = null;
  }

  /** The plate umpire makes a call (`now` in game ms; omit to start on the next update). */
  umpireCall(kind: UmpireCall, now?: number): void {
    this.umpCall = { kind, at: now ?? null };
  }

  /** Animate the umpire's call, if he's making one. */
  updateUmpire(now: number): void {
    if (!this.umpCall) return;
    if (this.umpCall.at === null) this.umpCall.at = now;
    const t = (now - this.umpCall.at) / 1000;
    if (t > 1.6) {
      this.umpCall = null;
      this.umpire.apply(UMPIRE_POSE);
      return;
    }
    this.umpire.apply(umpireCallPose(this.umpCall.kind, Math.max(0, t)));
  }

  /** Everyone back to their spots for the next pitch. */
  resetDefense(): void {
    for (const [pos, m] of this.fielders) {
      const root = m.model.root;
      root.rotation.x = 0;
      m.ready = 0;
      m.anim = undefined;
      m.last = null;
      if (pos === 'P') {
        root.position.set(0, MOUND_HEIGHT, RUBBER_Z);
        root.rotation.y = 0;
        m.model.apply(pitcherSetPose());
      } else if (pos === 'C') {
        root.position.set(0, 0, CATCHER_ROOT_Z);
        root.rotation.y = Math.PI;
        m.model.apply(catcherPose([0, 2.4, 1]));
      } else {
        const s = FIELD_SPOTS[pos];
        root.position.set(s.x, 0, s.z);
        root.rotation.y = Math.atan2(-s.x, -s.z);
        m.model.apply(fielderReadyPose(m.phase, 0));
      }
      m.lastX = root.position.x;
      m.lastZ = root.position.z;
    }
    if (this.batter) this.batter.root.visible = true;
  }

  /**
   * Fielders between pitches: relaxed, then settling into the ready crouch as the
   * pitcher delivers (`ready` true during the windup and the pitch).
   */
  idle(now: number, ready = false, dt = 1 / 60): void {
    for (const [pos, m] of this.fielders) {
      if (pos === 'P' || pos === 'C') continue;
      m.model.root.rotation.x = 0;
      m.ready += ((ready ? 1 : 0) - m.ready) * Math.min(1, dt * 5);
      m.model.apply(fielderReadyPose(now / 600 + m.phase, m.ready));
    }
  }

  /** Show runners leading off their bases (ids on 1st/2nd/3rd). */
  setBaseRunners(bases: ReadonlyArray<string | null>): void {
    for (let i = 0; i < 4; i++) {
      const r = this.runners[i];
      const on = i < 3 ? bases[i] : null;
      r.model.root.visible = !!on;
      if (!on) continue;
      const b = BASES[i + 1];
      const next = BASES[(i + 2) % 4];
      const dir = { x: next.x - b.x, z: next.z - b.z };
      const len = Math.hypot(dir.x, dir.z);
      // A few steps off the bag toward the next base.
      r.model.root.position.set(b.x + (dir.x / len) * 8, 0, b.z + (dir.z / len) * 8);
      r.model.root.rotation.y = Math.atan2(-dir.z, dir.x); // face home-ish (sideways to the line)
      r.model.apply(LEADOFF_POSE);
    }
  }

  // -------------------------------------------------------------------------
  // During a play

  /** Move everyone to match the play simulation. */
  applyPlay(sim: PlaySim, contactElapsed: number): void {
    const ball = sim.ballPosition();
    const b = sim.ball;
    const holderIdx = b.kind === 'held' || b.kind === 'loose' ? b.holder : -1;
    sim.fielders.forEach((f, idx) => {
      const m = this.fielders.get(f.pos)!;
      const root = m.model.root;
      root.rotation.order = 'YXZ';
      const moved = Math.hypot(f.x - m.lastX, f.z - m.lastZ);
      m.lastX = f.x;
      m.lastZ = f.z;
      root.position.set(f.x, moundY(f.x, f.z), f.z);
      root.rotation.x = 0;
      const speed = Math.hypot(f.vx, f.vz);
      if (f.pos === 'C' && contactElapsed < 0.4) return;
      const faceBall = () => (root.rotation.y = Math.atan2(ball.x - f.x, ball.z - f.z));

      // Laying out: tip forward, slide, then get back up.
      if (f.dive) {
        const t = sim.t - f.dive.t0;
        root.rotation.y = Math.atan2(f.dive.dx, f.dive.dz);
        const down = Math.min(1, t / 0.25);
        const up = Math.max(0, (t - 0.55) / 0.35);
        const tip = 1.35 * down * (1 - up);
        root.rotation.x = tip;
        root.position.y += 0.2 * Math.sin(tip);
        show(m, 'dive', divePose(), sim.t);
        return;
      }

      // Throwing: face the base and go through the crow hop.
      const lastThrow = [...sim.events].reverse().find((e) => e.type === 'throw' && e.from === f.pos);
      if (lastThrow && lastThrow.type === 'throw' && sim.t - lastThrow.time < 0.55) {
        const target = BASES[lastThrow.to % 4];
        root.rotation.y = Math.atan2(target.x - f.x, target.z - f.z);
        show(m, 'throw', throwPose((sim.t - lastThrow.time + 0.3) / 0.75), sim.t);
        return;
      }

      // Ball in hand: bring it to the throwing hand, turning toward where he'll throw.
      if (idx === holderIdx && b.kind === 'held') {
        faceBall();
        if (speed > 1) show(m, 'run', runPose((m.phase += moved * 0.45), Math.min(1, speed / 26)), sim.t);
        else show(m, 'transfer', transferPose(), sim.t);
        return;
      }
      // Bobbled ball on the ground: go get it and scoop it up.
      if (idx === holderIdx && b.kind === 'loose') {
        faceBall();
        const d = Math.hypot(ball.x - f.x, ball.z - f.z);
        if (d < 4) show(m, 'pickup', pickupPose(), sim.t);
        else show(m, 'run', runPose((m.phase += moved * 0.45), Math.min(1, speed / 26)), sim.t);
        return;
      }

      const base = speed > 1 ? runPose((m.phase += moved * 0.45), Math.min(1, speed / 26)) : fielderReadyPose(sim.t * 2 + m.phase, 1);
      if (speed > 1) root.rotation.y = Math.atan2(f.vx, f.vz);
      else faceBall();

      // Ball coming to him: reach the glove to where it is (in his own space).
      const dBall = Math.hypot(ball.x - f.x, ball.z - f.z);
      if (b.kind === 'path' && dBall < 12 && ball.y < 9) {
        root.updateMatrixWorld();
        tmpBall.set(ball.x, ball.y, ball.z);
        root.worldToLocal(tmpBall);
        show(m, 'reach', reachPose(base, [tmpBall.x, tmpBall.y, tmpBall.z]), sim.t);
        return;
      }
      // Taking a throw at a base: glove up as a target.
      if (b.kind === 'thrown' && b.receiver === idx) {
        faceBall();
        root.updateMatrixWorld();
        tmpBall.set(ball.x, Math.max(2, ball.y), ball.z);
        root.worldToLocal(tmpBall);
        show(m, 'target', reachPose(speed > 1 ? base : fielderReadyPose(0, 0.4), [tmpBall.x * 0.3, Math.min(6, tmpBall.y), 1.8]), sim.t);
        return;
      }
      show(m, speed > 1 ? 'run' : 'set', base, sim.t);
    });

    // Runners: each keeps his own model; the batter runs in his own body once he drops the bat.
    let models = this.runnerModels.get(sim);
    if (!models) {
      models = new Map();
      for (const r of sim.runners) if (!r.isBatter) models.set(r.id, Math.max(0, Math.min(2, r.base - 1)));
      this.runnerModels.set(sim, models);
    }
    const homeRun = sim.setup.path.homeRun && !sim.setup.foul;
    const amt = homeRun ? 0.42 : 1;
    const used = new Set<number>();
    for (const r of sim.runners) {
      let m: Mover;
      if (r.isBatter) {
        if (contactElapsed < 0.35) {
          this.batter.root.visible = true;
          continue;
        }
        if (!this.batterRun) this.startBatterRun(homeRun, sim.t);
        m = this.batterRun!;
      } else {
        const k = models.get(r.id) ?? 0;
        used.add(k);
        m = this.runners[k];
      }
      this.poseRunner(m, r, sim, amt, r.isBatter ? contactElapsed : 99);
    }
    this.runners.forEach((m, k) => {
      if (!used.has(k)) m.model.root.visible = false;
    });
    this.updateDroppedBat(1 / 60);
  }

  private startBatterRun(homeRun: boolean, t: number): void {
    const b = this.batter;
    this.batterRun = { model: b, phase: 0, lastX: b.root.position.x, lastZ: b.root.position.z, throwAt: -1, ready: 0, changeAt: t, anim: 'swing', last: null };
    // Let go of the bat: a flip on a home run, a toss otherwise.
    if (b.bat && this.droppedBat) {
      b.root.updateMatrixWorld();
      b.bat.updateMatrixWorld();
      b.bat.matrixWorld.decompose(this.droppedBat.position, this.droppedBat.quaternion, this.droppedBat.scale);
      this.droppedBat.scale.setScalar(Math.abs(this.droppedBat.scale.x));
      this.droppedBat.visible = true;
      b.bat.visible = false;
      const toFirst = new THREE.Vector3(1, 0, 0);
      this.batVel.set(toFirst.x * (homeRun ? 3 : 7) + (Math.random() - 0.5) * 3, homeRun ? 17 : 6, 4 + Math.random() * 3);
      this.batSpin.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 4, homeRun ? 14 : 7);
      this.batBounces = 0;
    }
  }

  private updateDroppedBat(dt: number): void {
    const bat = this.droppedBat;
    if (!bat || !bat.visible || this.batBounces > 2) return;
    this.batVel.y -= 32 * dt;
    bat.position.addScaledVector(this.batVel, dt);
    bat.rotation.x += this.batSpin.x * dt;
    bat.rotation.y += this.batSpin.y * dt;
    bat.rotation.z += this.batSpin.z * dt;
    if (bat.position.y < 0.12 && this.batVel.y < 0) {
      bat.position.y = 0.12;
      this.batBounces++;
      this.batVel.set(this.batVel.x * 0.5, -this.batVel.y * 0.3, this.batVel.z * 0.5);
      this.batSpin.multiplyScalar(0.4);
      if (this.batBounces > 2) {
        // Come to rest lying flat on the dirt.
        const dir = new THREE.Vector3(0, 1, 0).applyQuaternion(bat.quaternion);
        dir.y = 0;
        if (dir.lengthSq() < 1e-4) dir.set(1, 0, 0);
        bat.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
      }
    }
  }

  private poseRunner(m: Mover, r: PlaySim['runners'][number], sim: PlaySim, amt: number, sinceContact: number): void {
    const rt = m.model.root;
    rt.visible = r.state !== 'scored';
    if (!rt.visible) return;
    rt.rotation.order = 'YXZ';
    rt.rotation.x = 0;
    if (r.state === 'out') {
      // Thrown out: pull up where he was and stand there.
      rt.position.set(m.lastX, 0, m.lastZ);
      show(m, 'stand', STAND_POSE, sim.t);
      return;
    }
    let p = sim.runnerPosition(r);
    // The batter starts from the box, not the middle of the plate.
    if (sinceContact < 0.8) {
      const k = Math.min(1, (sinceContact - 0.35) / 0.45);
      p = { x: this.batterHome.x + (p.x - this.batterHome.x) * k, z: this.batterHome.z + (p.z - this.batterHome.z) * k };
    }
    const moved = Math.hypot(p.x - m.lastX, p.z - m.lastZ);
    m.lastX = p.x;
    m.lastZ = p.z;
    rt.position.set(p.x, 0, p.z);
    const toward = r.returning ? r.base : r.next;
    const target: XZ = BASES[((toward ?? r.base) + 4) % 4];

    // Slide in on a close play: the ball is (nearly) there and he's a few steps away.
    if (r.state === 'run' && toward !== null && toward > 1) {
      const left = r.returning ? r.prog : 90 - r.prog;
      const b = sim.ball;
      const bp = basePos(toward);
      const ballThere =
        (b.kind === 'thrown' && b.base === toward && b.t1 - sim.t < 0.9) ||
        (b.kind === 'held' && Math.hypot(sim.fielders[b.holder].x - bp.x, sim.fielders[b.holder].z - bp.z) < 10);
      if (ballThere && left < 11 && left > 0.5 && (m.slideUntil ?? -1) < sim.t) {
        m.slideUntil = sim.t + left / 22 + 0.7;
        const d = { x: (target.x - p.x) / (Math.hypot(target.x - p.x, target.z - p.z) || 1), z: (target.z - p.z) / (Math.hypot(target.x - p.x, target.z - p.z) || 1) };
        this.onDust?.({ x: p.x, y: 0, z: p.z }, 1.4, d);
      }
    }
    if ((m.slideUntil ?? -1) > sim.t) {
      rt.rotation.y = Math.atan2(target.x - p.x, target.z - p.z);
      show(m, 'slide', slidePose(), sim.t);
      if (moved > 0.05 && Math.random() < 0.35) this.onDust?.({ x: p.x, y: 0, z: p.z }, 0.6, { x: 0, z: 0 });
      return;
    }
    if (r.state === 'run' && moved > 0.001) {
      rt.rotation.y = Math.atan2(target.x - p.x, target.z - p.z);
      m.phase += moved * (amt < 1 ? 0.62 : 0.42);
      show(m, amt < 1 ? 'jog' : 'run', runPose(m.phase, amt), sim.t);
    } else {
      rt.rotation.y = Math.atan2(-p.x, -p.z) + Math.PI; // face the infield
      show(m, 'lead', LEADOFF_POSE, sim.t);
    }
  }

  /** World position of a fielder's hand (for the ball in hand). */
  fielderPosition(pos: FieldPosition): THREE.Vector3 {
    return this.fielders.get(pos)!.model.root.position.clone();
  }
}
