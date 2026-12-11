import * as THREE from 'three';
import type { Sfx } from '../audio/sfx';
import { fenceDistance } from '../core/constants';
import type { Input } from '../core/input';
import type { FieldPosition, Vec3 } from '../core/types';
import { sprayOf } from '../sim/battedBall';
import { basePos, PLAY_DT, PlaySim, type FielderControl, type PlayOutcome, type PlaySetup } from '../sim/playSim';
import type { FieldActors } from '../scene/actors';
import type { BallView } from '../scene/ballView';
import type { CameraRig, Shot } from '../scene/cameraRig';
import type { Effects } from '../scene/effects';
import type { Hud } from '../ui/hud';

const BASE_NAMES = ['home', 'first', 'second', 'third', 'home'];
const LINGER_S = 1.3;
/** Replays run at this fraction of real speed. */
const REPLAY_SPEED = 0.42;
/** Don't cut away from a camera angle sooner than this (seconds). */
const MIN_SHOT_S = 0.9;

export interface LivePlayDeps {
  scene: THREE.Scene;
  actors: FieldActors;
  ball: BallView;
  cam: CameraRig;
  input: Input;
  hud: Hud;
  sfx: Sfx;
  fx: Effects;
  crowd: { excite: (level: number, seconds: number) => void };
  /** Player names for event call-outs. */
  nameOf?: (id: string) => string;
  /** You hit it: watch it off the bat from the ground for a moment before the wide view. */
  groundCam?: { bats: 'L' | 'R' };
  /**
   * For replays: re-poses the batter, pitcher and catcher for a moment `t` seconds from
   * contact (negative = before it) and returns where the pitched ball was, or null once
   * the batted ball has taken over. `begin` puts everyone back where they started.
   */
  rewind?: { lead: number; begin: () => void; at: (t: number) => Vec3 | null };
  /** Contact quality 0..1 (bigger hits freeze the frame and shake the camera harder). */
  contactQuality?: number;
}

/** Seconds the camera stays at ground level, behind the plate, after you hit the ball. */
const GROUND_HOLD_S = 3.0;

type ReplayKind = 'homeRun' | 'dive' | 'doublePlay' | 'plateOut' | 'triple';

const REPLAY_TITLE: Record<ReplayKind, string> = {
  homeRun: 'Home run',
  dive: 'Diving catch',
  doublePlay: 'Double play',
  plateOut: 'Out at the plate',
  triple: 'Triple',
};

interface Replay {
  sim: PlaySim;
  kind: ReplayKind;
  /** Seconds from contact; starts negative (the pitch on its way in). */
  t: number;
  acc: number;
  end: number;
  doneFor: number;
}

/**
 * Plays a ball in play in real time from a PlaySim: fielders chase and throw, runners
 * run, and a broadcast-style director cuts between camera angles. Big plays get a
 * slow-motion replay from the pitch on. Optionally the user controls one outfielder.
 */
export class LivePlay {
  readonly sim: PlaySim;
  done = false;
  /** Show replays of big plays (off for automated tests). */
  replays = true;
  private elapsed = 0;
  private acc = 0;
  private doneFor = 0;
  private eventIdx = 0;
  private pendingThrow: number | null = null;
  private marker: THREE.Mesh | null = null;
  private unsubs: Array<() => void> = [];
  private camLook = new THREE.Vector3();
  /** Ground-level camera until this many seconds into the play (0 = not used). */
  private groundUntil = 0;
  /** Seconds of near-frozen time right after contact (hit-stop). */
  private freeze = 0;
  private prevBallY = 10;
  private landedHR = false;
  private shot = '';
  private shotAt = -10;
  private replay: Replay | null = null;
  /** What the user did with their fielder, step by step, so a replay can do it again. */
  private readonly moveLog: Array<{ x: number; z: number }> = [];
  private readonly throwLog: Array<number | null> = [];
  private readonly setup: PlaySetup;
  /** Test hook: steer the user's fielder toward the landing spot and throw. */
  autoField = false;

  constructor(
    setup: PlaySetup,
    private readonly d: LivePlayDeps,
    private readonly userPosition: FieldPosition | null = null,
  ) {
    if (userPosition) {
      const control: FielderControl = {
        move: () => {
          const m = this.moveInput();
          this.moveLog.push(m);
          return m;
        },
        takeThrow: () => {
          const t = this.pendingThrow;
          this.pendingThrow = null;
          this.throwLog.push(t);
          return t;
        },
      };
      setup = { ...setup, userPosition, control };
      this.unsubs.push(
        d.input.onKey((e) => {
          if (['1', '2', '3', '4'].includes(e.key) && this.sim.userHasBall()) this.pendingThrow = Number(e.key);
        }),
      );
      this.marker = new THREE.Mesh(
        new THREE.RingGeometry(2.2, 3.2, 32),
        new THREE.MeshBasicMaterial({ color: '#ffd84a', transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }),
      );
      this.marker.rotation.x = -Math.PI / 2;
      d.scene.add(this.marker);
      d.hud.hint('<kbd>W A S D</kbd> / <kbd>Arrows</kbd> run to the ball &nbsp; catch is automatic &nbsp; then throw <kbd>1</kbd> 1st <kbd>2</kbd> 2nd <kbd>3</kbd> 3rd <kbd>4</kbd> home');
    }
    this.setup = setup;
    this.sim = new PlaySim(setup);
    this.unsubs.push(
      d.input.onKey((e) => {
        if (e.key === ' ') this.skip();
      }),
      d.input.onClick(() => this.skip()),
    );

    const start = this.sim.ballPosition();
    const q = d.contactQuality ?? 0.5;
    if (!setup.foul) {
      d.fx.contact(start, q);
      // A barrel freezes the frame for an instant and rocks the camera.
      if (q > 0.8) this.freeze = 0.09;
      d.cam.shake(d.groundCam ? 0.2 + q * 0.45 : 0.1 + q * 0.2);
      const big = setup.path.distance > 330 ? 0.9 : setup.path.distance > 230 ? 0.45 : 0.25;
      d.crowd.excite(big, 2.5);
    }
    d.fx.trail(null);

    if (!userPosition && d.groundCam) {
      // Stay down at field level behind the plate and watch the ball go.
      this.groundUntil = setup.foul ? 1.6 : GROUND_HOLD_S;
      this.camLook.set(start.x, start.y, start.z - 20);
      d.cam.setShot('custom', this.groundShot(start), false);
      this.shot = 'ground';
    } else if (!userPosition) {
      d.cam.setShot('follow', null);
      this.shot = 'broadcast';
    } else {
      const f = this.userFielder();
      this.camLook.set(setup.path.landing.x, 20, setup.path.landing.z);
      d.cam.setShot('custom', this.fielderShot(f.x, f.z), true);
    }
  }

  get outcome(): PlayOutcome | null {
    return this.sim.outcome;
  }

  /** Space / click: skip the replay (or the linger after the play). */
  skip(): void {
    if (this.replay) this.endReplay();
    else if (this.sim.done && this.doneFor > 0.3) this.done = true;
  }

  private userFielder() {
    return this.sim.fielders.find((f) => f.pos === this.userPosition)!;
  }

  private moveInput(): { x: number; z: number } {
    if (this.autoField) {
      const f = this.userFielder();
      const target = this.sim.ball.kind === 'path' ? this.sim.landing : { x: f.x, z: f.z };
      const bp = this.sim.ballPosition();
      const t = this.sim.t > this.sim.setup.path.landingTime ? { x: bp.x, z: bp.z } : target;
      const dx = t.x - f.x;
      const dz = t.z - f.z;
      const len = Math.hypot(dx, dz);
      if (this.sim.userHasBall() && this.sim.ball.kind === 'held' && this.sim.t > this.sim.ball.releaseAt) this.pendingThrow = 2;
      return len < 1 ? { x: 0, z: 0 } : { x: dx / len, z: dz / len };
    }
    const i = this.d.input;
    let fwd = 0;
    let side = 0;
    if (i.isDown('w', 'arrowup')) fwd += 1;
    if (i.isDown('s', 'arrowdown')) fwd -= 1;
    if (i.isDown('d', 'arrowright')) side += 1;
    if (i.isDown('a', 'arrowleft')) side -= 1;
    if (!fwd && !side) return { x: 0, z: 0 };
    const cam = this.d.cam.camera;
    const f = new THREE.Vector3();
    cam.getWorldDirection(f);
    f.y = 0;
    f.normalize();
    const r = new THREE.Vector3(-f.z, 0, f.x); // right of forward
    const x = f.x * fwd + r.x * side;
    const z = f.z * fwd + r.z * side;
    const len = Math.hypot(x, z);
    return { x: x / len, z: z / len };
  }

  // ---------------------------------------------------------------------------
  // Camera angles

  /**
   * Field-level view from the camera well beside home plate (on the side away from the
   * batter, clear of the catcher and umpire), zooming in as the ball gets farther away.
   */
  private groundShot(ball: Vec3): Shot {
    const away = this.d.groundCam?.bats === 'L' ? -1 : 1;
    const pos = new THREE.Vector3(away * 13, 4.5, 9);
    const dist = Math.hypot(ball.x - pos.x, ball.z - pos.z);
    const fov = THREE.MathUtils.clamp(52 - dist * 0.1, 24, 52);
    return { pos, look: this.camLook.clone(), fov };
  }

  private fielderShot(x: number, z: number): Shot {
    // Behind the fielder, looking in toward the infield / the ball.
    const back = new THREE.Vector3(x, 0, z).normalize();
    const pos = new THREE.Vector3(x + back.x * 30, 12, z + back.z * 30);
    return { pos, look: this.camLook.clone(), fov: 58 };
  }

  /** The center-field camera: a long lens over the pitcher's shoulder at the batter. */
  private cfShot(): Shot {
    return { pos: new THREE.Vector3(9, 27, -410), look: new THREE.Vector3(0, 3.6, 0), fov: 4.6 };
  }

  /** Low and close in front of a fielder making a play, facing him. */
  private catchShot(f: { x: number; z: number }, ball: Vec3, close: number): Shot {
    const toHome = new THREE.Vector3(-f.x, 0, -f.z).normalize();
    const side = new THREE.Vector3(-toHome.z, 0, toHome.x);
    const pos = new THREE.Vector3(f.x, 0, f.z).addScaledVector(toHome, close).addScaledVector(side, close * 0.35);
    pos.y = close > 25 ? 7 : 4.5;
    const look = new THREE.Vector3(f.x, 4.5, f.z).lerp(new THREE.Vector3(ball.x, Math.min(ball.y, 30), ball.z), 0.35);
    return { pos, look, fov: close > 25 ? 40 : 46 };
  }

  /** On a base, from just outside the diamond, to watch a throw and a runner arrive. */
  private baseShot(base: number, ball: Vec3): Shot {
    const b = basePos(base);
    const out = base % 4 === 0 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(b.x, 0, b.z + 63.6).normalize();
    const side = new THREE.Vector3(-out.z, 0, out.x);
    const pos = new THREE.Vector3(b.x, 9, b.z).addScaledVector(out, 40).addScaledVector(side, 16);
    const look = new THREE.Vector3(b.x, 3, b.z).lerp(new THREE.Vector3(ball.x, ball.y, ball.z), 0.25);
    return { pos, look, fov: 42 };
  }

  /** Beside the landing spot of a home run, inside the wall, watching it come in. */
  private wallShot(ball: Vec3): Shot {
    const L = this.setup.path.landing;
    const spray = sprayOf(L);
    const r = (spray * Math.PI) / 180;
    const dir = new THREE.Vector3(Math.sin(r), 0, -Math.cos(r));
    const side = new THREE.Vector3(-dir.z, 0, dir.x).multiplyScalar(spray > 0 ? -1 : 1);
    const pos = dir.clone().multiplyScalar(fenceDistance(spray) - 55).addScaledVector(side, 70);
    pos.y = 14;
    return { pos, look: new THREE.Vector3(ball.x, ball.y, ball.z), fov: 50 };
  }

  /** Pick the angle for this moment of the play (broadcast-director rules). */
  private direct(sim: PlaySim, t: number, replay: Replay | null): { name: string; shot: Shot | null } {
    const bp = sim.ballPosition();
    const path = this.setup.path;
    const b = sim.ball;
    if (replay && t < 0.25) return { name: 'cf', shot: this.cfShot() };
    if (!replay && this.groundUntil > 0 && t < this.groundUntil) return { name: 'ground', shot: null };
    if (path.homeRun && !this.setup.foul) {
      if (replay && t < path.landingTime - 1.1) {
        const fov = THREE.MathUtils.clamp(48 - Math.hypot(bp.x, bp.z) * 0.1, 18, 48);
        return { name: 'chase', shot: { pos: new THREE.Vector3(0, 5.5, 26), look: this.towardLanding(bp, 0.28), fov } };
      }
      // Once it's gone: up high behind the plate, out toward the fireworks over center.
      if (!replay && t > path.landingTime + 0.5) {
        return { name: 'fireworks', shot: { pos: new THREE.Vector3(0, 46, 70), look: new THREE.Vector3(path.landing.x * 0.4, 95, -420), fov: 56 } };
      }
      if (t > 0.9) return { name: 'wall', shot: this.wallShot(bp) };
    }
    const diver = sim.fielders.find((f) => f.dive);
    if (replay && diver) return { name: `dive:${diver.pos}`, shot: this.catchShot(diver, bp, 18) };
    if (b.kind === 'path' && sim.t < path.landingTime) {
      const chaser = sim.fielders
        .filter((f) => f.role === 'chase' && f.intercept && f.intercept.air)
        .sort((a, c) => a.intercept!.t - c.intercept!.t)[0];
      if (chaser && Math.hypot(chaser.x, chaser.z) > 170 && chaser.intercept!.t - sim.t < 1.5) {
        return { name: `catch:${chaser.pos}`, shot: this.catchShot(chaser, bp, 34) };
      }
    }
    if (b.kind === 'thrown') {
      const to = basePos(b.base);
      const far = Math.hypot(b.from.x - to.x, b.from.z - to.z) > 100;
      if (b.base % 4 === 0 || far) return { name: `base:${b.base}`, shot: this.baseShot(b.base, bp) };
    }
    // Hold a base shot while the ball is held there (the tag, the runner sliding in).
    if (this.shot.startsWith('base:') && b.kind === 'held') {
      return { name: this.shot, shot: this.baseShot(Number(this.shot.slice(5)), bp) };
    }
    return { name: 'broadcast', shot: null };
  }

  /** A look-at point between the ball and where it'll come down, so the frame isn't all sky. */
  private towardLanding(bp: Vec3, k: number): THREE.Vector3 {
    const L = this.setup.path.landing;
    return new THREE.Vector3(bp.x, bp.y, bp.z).lerp(new THREE.Vector3(L.x, 12, L.z), k);
  }

  private runDirector(sim: PlaySim, t: number, dt: number, replay: Replay | null): void {
    const { cam } = this.d;
    const bp = sim.ballPosition();
    const pick = this.direct(sim, t, replay);
    if (pick.name !== this.shot) {
      const forced = this.shot === 'ground' || this.shot === 'cf' || this.shot === '' || (this.shot === 'chase' && pick.name === 'wall');
      if (forced || this.elapsed - this.shotAt >= MIN_SHOT_S) {
        this.shot = pick.name;
        this.shotAt = this.elapsed;
        if (pick.shot) cam.cut(pick.shot);
        else if (pick.name === 'broadcast') {
          cam.setShot('follow', null);
          cam.follow(bp);
        }
        return;
      }
    }
    if (this.shot === 'ground') {
      // Fly balls: keep some of the outfield in frame rather than chasing the ball into the sky.
      const look = this.setup.path.landingTime > 2 && !this.setup.foul ? this.towardLanding(bp, 0.35) : new THREE.Vector3(bp.x, bp.y, bp.z);
      this.camLook.lerp(look, Math.min(1, dt * 8));
      const s = this.groundShot(bp);
      cam.steer(s.pos, s.look, s.fov);
    } else if (this.shot === 'broadcast') {
      cam.follow(bp);
    } else if (pick.name === this.shot && pick.shot) {
      cam.steer(pick.shot.pos, pick.shot.look, pick.shot.fov);
    }
  }

  // ---------------------------------------------------------------------------
  // Frame update

  update(dt: number): void {
    if (this.done) return;
    if (this.replay) {
      this.updateReplay(dt);
      return;
    }
    // Hit-stop: the first instant after a barrel plays at a crawl.
    let simDt = dt;
    if (this.freeze > 0) {
      this.freeze -= dt;
      simDt = dt * 0.08;
    }
    this.acc += simDt;
    while (this.acc >= PLAY_DT && !this.sim.done) {
      this.sim.step(PLAY_DT);
      this.acc -= PLAY_DT;
    }
    this.elapsed += simDt;
    const { actors, ball, cam } = this.d;
    actors.applyPlay(this.sim, this.elapsed);
    const bp = this.sim.ballPosition();
    ball.set(bp, this.elapsed * 20, false);
    this.ballEffects(this.sim, bp, false);

    if (this.userPosition) {
      const f = this.userFielder();
      // Don't tilt up so far on a high fly that your fielder drops out of the frame.
      const target = new THREE.Vector3(bp.x, Math.min(bp.y, 24), bp.z);
      if (this.sim.ball.kind !== 'path') target.set((f.x + basePos(2).x) / 2, 5, (f.z + basePos(2).z) / 2);
      this.camLook.lerp(target, Math.min(1, dt * 4));
      const shot = this.fielderShot(f.x, f.z);
      cam.steer(shot.pos, shot.look, shot.fov);
      if (this.marker) {
        this.marker.visible = this.sim.ball.kind === 'path' && this.sim.t < this.sim.setup.path.landingTime;
        this.marker.position.set(this.sim.landing.x, 0.15, this.sim.landing.z);
      }
      if (this.sim.userHasBall()) this.d.hud.hint('Throw: <kbd>1</kbd> first &nbsp; <kbd>2</kbd> second &nbsp; <kbd>3</kbd> third &nbsp; <kbd>4</kbd> home');
    } else {
      this.runDirector(this.sim, this.elapsed, dt, null);
    }

    this.processEvents();

    if (this.sim.done) {
      this.doneFor += dt;
      if (this.doneFor > LINGER_S) {
        const kind = this.replays ? this.replayKind() : null;
        if (kind) this.startReplay(kind);
        else this.done = true;
      }
    }
  }

  /** Trail behind the batted ball, dust where it bounces, fireworks when it leaves the yard. */
  private ballEffects(sim: PlaySim, bp: Vec3, replay: boolean): void {
    const { fx } = this.d;
    const path = this.setup.path;
    if (sim.ball.kind === 'path' && !this.setup.foul && sim.t < path.duration) fx.trail(bp);
    else fx.trail(null);
    if (sim.ball.kind === 'path' && this.prevBallY > 0.7 && bp.y <= 0.7 && sim.t > 0.05 && sim.t < path.duration) {
      fx.dustAt(bp, sim.t < path.landingTime + 0.05 ? 1.1 : 0.55);
    }
    this.prevBallY = bp.y;
    if (path.homeRun && !this.setup.foul && !this.landedHR && sim.t >= path.landingTime - 0.1) {
      this.landedHR = true;
      if (!replay) {
        fx.celebrate();
        this.d.crowd.excite(1, 7);
        this.d.sfx.crowd(1, 5);
      }
    }
  }

  private processEvents(): void {
    const { sfx, hud, fx, crowd } = this.d;
    const name = (id: string) => this.d.nameOf?.(id) ?? '';
    while (this.eventIdx < this.sim.events.length) {
      const e = this.sim.events[this.eventIdx++];
      switch (e.type) {
        case 'catch':
          sfx.mittPop(80);
          if (e.air && e.pos === this.userPosition) hud.flash('Caught it!');
          else if (e.dive) hud.flash(`Diving stop by the ${e.pos}!`);
          if (e.air && e.dive) crowd.excite(0.8, 3);
          break;
        case 'dive': {
          if (!e.caught) hud.flash(`${e.pos} dives... can't get it!`);
          const f = this.sim.fielders.find((x) => x.pos === e.pos);
          if (f) fx.dustAt({ x: f.x, y: 0, z: f.z }, 1.8, undefined, f.dive ? { x: f.dive.dx, z: f.dive.dz } : undefined);
          break;
        }
        case 'bobble':
          hud.flash(e.air ? `${e.pos} drops it!` : `${e.pos} bobbles it!`);
          break;
        case 'miss':
          hud.flash(`Past the ${e.pos}!`);
          break;
        case 'wide':
          hud.flash(`Wide throw pulls the ${e.pos} off the bag!`);
          break;
        case 'throw':
          sfx.whoosh();
          break;
        case 'out':
          hud.flash(`${name(e.runnerId)} out at ${BASE_NAMES[e.base]}`.trim());
          if (e.base % 4 === 0) this.d.actors.umpireCall('out');
          fx.dustAt({ ...basePos(e.base), y: 0 }, 1.2);
          crowd.excite(0.35, 1.5);
          break;
        case 'score':
          // A play at the plate: the umpire signals safe.
          if (this.sim.ball.kind === 'thrown' && this.sim.ball.base % 4 === 0) this.d.actors.umpireCall('safe');
          sfx.crowd(0.4, 1.5);
          hud.flash(`${name(e.runnerId)} scores!`.trim());
          fx.dustAt({ x: 0, y: 0, z: 0 }, 1.2);
          crowd.excite(0.6, 2.5);
          break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Replays

  private replayKind(): ReplayKind | null {
    const o = this.sim.outcome;
    if (!o || o.kind !== 'play') return null;
    const ev = this.sim.events;
    if (o.batterResult === 'homeRun' && this.setup.path.homeRun) return 'homeRun';
    if (ev.some((e) => e.type === 'dive' && e.caught)) return 'dive';
    if (o.doublePlay) return 'doublePlay';
    if (ev.some((e) => e.type === 'out' && e.base % 4 === 0)) return 'plateOut';
    if (o.batterResult === 'triple') return 'triple';
    return null;
  }

  private replayEnd(kind: ReplayKind): number {
    const ev = this.sim.events;
    const last = this.sim.t;
    const at = (pred: (e: (typeof ev)[number]) => boolean) => ev.find(pred)?.time ?? last;
    switch (kind) {
      case 'homeRun':
        return Math.min(last, this.setup.path.landingTime + 1.3);
      case 'dive':
        return Math.min(last, at((e) => e.type === 'dive') + 1.5);
      case 'doublePlay':
        return Math.min(last, (ev.filter((e) => e.type === 'out')[1]?.time ?? last) + 0.9);
      case 'plateOut':
        return Math.min(last, at((e) => e.type === 'out' && e.base % 4 === 0) + 1.2);
      default:
        return last;
    }
  }

  private startReplay(kind: ReplayKind): void {
    // Re-run the same play: the sim is deterministic, and the user's inputs are replayed.
    let mi = 0;
    let ti = 0;
    const control: FielderControl | undefined = this.setup.control
      ? {
          move: () => this.moveLog[mi++] ?? { x: 0, z: 0 },
          takeThrow: () => this.throwLog[ti++] ?? null,
        }
      : undefined;
    const sim = new PlaySim({ ...this.setup, control });
    const lead = this.d.rewind?.lead ?? 0;
    this.replay = { sim, kind, t: -lead, acc: 0, end: this.replayEnd(kind), doneFor: 0 };
    this.shot = '';
    this.shotAt = -10;
    this.prevBallY = 10;
    this.landedHR = false;
    if (this.marker) this.marker.visible = false;
    this.d.fx.trail(null);
    this.d.rewind?.begin();
    this.d.hud.replay(true);
    this.d.hud.flash(REPLAY_TITLE[kind]);
  }

  private endReplay(): void {
    this.replay = null;
    this.d.hud.replay(false);
    this.d.fx.trail(null);
    this.done = true;
  }

  private updateReplay(dt: number): void {
    const r = this.replay!;
    const { actors, ball } = this.d;
    const step = dt * REPLAY_SPEED;
    const before = r.t;
    r.t += step;
    this.elapsed += step;
    if (r.t < 0) {
      const p = this.d.rewind?.at(r.t);
      if (p) ball.set(p, r.t * 20, false);
    } else {
      if (before < 0) {
        this.d.sfx.batCrack(this.d.contactQuality ?? 0.6);
        this.d.fx.contact(r.sim.ballPosition(), this.d.contactQuality ?? 0.6);
      }
      r.acc += step;
      while (r.acc >= PLAY_DT && !r.sim.done && r.sim.t < r.end) {
        r.sim.step(PLAY_DT);
        r.acc -= PLAY_DT;
      }
      actors.applyPlay(r.sim, r.t);
      if (r.t < 0.6) this.d.rewind?.at(r.t);
      const bp = r.sim.ballPosition();
      ball.set(bp, r.t * 20, false);
      this.ballEffects(r.sim, bp, true);
    }
    this.runDirector(r.sim, r.t, step, r);
    if (r.sim.done || r.sim.t >= r.end) {
      r.doneFor += dt;
      if (r.doneFor > 1.1) this.endReplay();
    }
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    if (this.marker) this.d.scene.remove(this.marker);
    this.d.hud.replay(false);
    this.d.fx.trail(null);
  }
}
