import * as THREE from 'three';
import { FOUL_ANGLE, fenceDistance, WALL_HEIGHT } from '../core/constants';
import type { Vec3 } from '../core/types';

/**
 * Particle effects for the ballpark: dust and dirt kicked up by the ball and the
 * players, sparks and fireworks, camera flashes in the crowd, and a ribbon trail behind
 * batted balls. Everything is pooled: two point clouds (soft dust, glowing sparks) and
 * one ribbon, updated on the CPU each frame.
 */

export type Surface = 'dirt' | 'grass' | 'chalk' | 'track';

const DUST_COLORS: Record<Surface, THREE.Color[]> = {
  dirt: [new THREE.Color('#c99466'), new THREE.Color('#b47c52'), new THREE.Color('#d8ab80')],
  track: [new THREE.Color('#a8714a'), new THREE.Color('#946140')],
  grass: [new THREE.Color('#5d9c45'), new THREE.Color('#7bb35a'), new THREE.Color('#b9a27a')],
  chalk: [new THREE.Color('#f4f1e8'), new THREE.Color('#e6e2d6')],
};

interface Pool {
  points: THREE.Points;
  pos: Float32Array;
  col: Float32Array;
  size: Float32Array;
  alpha: Float32Array;
  vel: Float32Array;
  life: Float32Array;
  maxLife: Float32Array;
  grow: Float32Array;
  drag: Float32Array;
  grav: Float32Array;
  baseAlpha: Float32Array;
  next: number;
  n: number;
}

function softDot(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.55)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

function makePool(n: number, additive: boolean, tex: THREE.Texture): Pool {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const size = new Float32Array(n);
  const alpha = new Float32Array(n);
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('size', new THREE.BufferAttribute(size, 1));
  geo.setAttribute('alpha', new THREE.BufferAttribute(alpha, 1));
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: tex }, scale: { value: 600 }, boost: { value: additive ? 4.0 : 1.0 } },
    vertexShader: `
      attribute float size;
      attribute float alpha;
      attribute vec3 color;
      varying vec3 vColor;
      varying float vAlpha;
      uniform float scale;
      void main() {
        vColor = color;
        vAlpha = alpha;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = size * scale / max(1.0, -mv.z);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform sampler2D map;
      uniform float boost;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        float a = texture2D(map, gl_PointCoord).a * vAlpha;
        if (a < 0.01) discard;
        gl_FragColor = vec4(vColor * boost, a);
      }`,
    transparent: true,
    depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  points.renderOrder = additive ? 8 : 7;
  return {
    points,
    pos,
    col,
    size,
    alpha,
    vel: new Float32Array(n * 3),
    life: new Float32Array(n),
    maxLife: new Float32Array(n),
    grow: new Float32Array(n),
    drag: new Float32Array(n),
    grav: new Float32Array(n),
    baseAlpha: new Float32Array(n),
    next: 0,
    n,
  };
}

interface Spawn {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  grow: number;
  life: number;
  color: THREE.Color;
  alpha: number;
  drag: number;
  grav: number;
}

function spawn(p: Pool, s: Spawn): void {
  const i = p.next;
  p.next = (p.next + 1) % p.n;
  p.pos[i * 3] = s.x;
  p.pos[i * 3 + 1] = s.y;
  p.pos[i * 3 + 2] = s.z;
  p.vel[i * 3] = s.vx;
  p.vel[i * 3 + 1] = s.vy;
  p.vel[i * 3 + 2] = s.vz;
  p.col[i * 3] = s.color.r;
  p.col[i * 3 + 1] = s.color.g;
  p.col[i * 3 + 2] = s.color.b;
  p.size[i] = s.size;
  p.grow[i] = s.grow;
  p.life[i] = s.life;
  p.maxLife[i] = s.life;
  p.baseAlpha[i] = s.alpha;
  p.alpha[i] = s.alpha;
  p.drag[i] = s.drag;
  p.grav[i] = s.grav;
}

function step(p: Pool, dt: number): void {
  for (let i = 0; i < p.n; i++) {
    if (p.life[i] <= 0) {
      p.alpha[i] = 0;
      continue;
    }
    p.life[i] -= dt;
    const k = Math.max(0, p.life[i] / p.maxLife[i]);
    const d = Math.exp(-p.drag[i] * dt);
    p.vel[i * 3] *= d;
    p.vel[i * 3 + 1] = p.vel[i * 3 + 1] * d - p.grav[i] * dt;
    p.vel[i * 3 + 2] *= d;
    p.pos[i * 3] += p.vel[i * 3] * dt;
    p.pos[i * 3 + 1] = Math.max(0.05, p.pos[i * 3 + 1] + p.vel[i * 3 + 1] * dt);
    p.pos[i * 3 + 2] += p.vel[i * 3 + 2] * dt;
    p.size[i] += p.grow[i] * dt;
    // Fade in fast, out slowly.
    p.alpha[i] = p.baseAlpha[i] * Math.min(1, (1 - k) * 8) * k;
  }
  const g = p.points.geometry;
  for (const name of ['position', 'color', 'size', 'alpha']) (g.getAttribute(name) as THREE.BufferAttribute).needsUpdate = true;
}

/** A camera-facing ribbon behind the batted ball, fading toward its tail. */
class Ribbon {
  readonly mesh: THREE.Mesh;
  private readonly pts: THREE.Vector3[] = [];
  private readonly maxPts = 48;
  private readonly pos: Float32Array;
  private readonly alpha: Float32Array;
  width = 0.11;

  constructor() {
    const n = this.maxPts * 2;
    this.pos = new Float32Array(n * 3);
    this.alpha = new Float32Array(n);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute('alpha', new THREE.BufferAttribute(this.alpha, 1));
    const idx: number[] = [];
    for (let i = 0; i < this.maxPts - 1; i++) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    geo.setIndex(idx);
    const mat = new THREE.ShaderMaterial({
      vertexShader: `attribute float alpha; varying float vA; void main(){ vA = alpha; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying float vA; void main(){ gl_FragColor = vec4(vec3(1.0, 0.97, 0.9) * 1.6, vA); }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 9;
    this.mesh.visible = false;
  }

  push(p: Vec3): void {
    const last = this.pts[this.pts.length - 1];
    if (last && last.distanceToSquared(new THREE.Vector3(p.x, p.y, p.z)) < 0.25) return;
    this.pts.push(new THREE.Vector3(p.x, p.y, p.z));
    if (this.pts.length > this.maxPts) this.pts.shift();
  }

  clear(): void {
    this.pts.length = 0;
    this.mesh.visible = false;
  }

  update(camera: THREE.Camera): void {
    const n = this.pts.length;
    this.mesh.visible = n >= 2;
    if (n < 2) return;
    const eye = camera.position;
    const side = new THREE.Vector3();
    const dir = new THREE.Vector3();
    const view = new THREE.Vector3();
    for (let i = 0; i < this.maxPts; i++) {
      const j = Math.min(i, n - 1);
      const p = this.pts[j];
      const q = this.pts[Math.min(j + 1, n - 1)];
      const o = this.pts[Math.max(j - 1, 0)];
      dir.subVectors(q, o).normalize();
      view.subVectors(eye, p).normalize();
      side.crossVectors(dir, view).normalize();
      // As wide as the (enlarged) ball near its head, tapering to nothing at the tail.
      const t = j / (n - 1);
      const zoom = camera instanceof THREE.PerspectiveCamera ? Math.min(1, Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / 0.364) : 1;
      const w = this.width * t * Math.max(1, (p.distanceTo(eye) / 55) * zoom);
      this.pos.set([p.x + side.x * w, p.y + side.y * w, p.z + side.z * w], i * 6);
      this.pos.set([p.x - side.x * w, p.y - side.y * w, p.z - side.z * w], i * 6 + 3);
      const a = i < n ? 0.4 * t * t : 0;
      this.alpha[i * 2] = a;
      this.alpha[i * 2 + 1] = a;
    }
    const g = this.mesh.geometry;
    (g.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (g.getAttribute('alpha') as THREE.BufferAttribute).needsUpdate = true;
  }
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/** Is this spot on dirt (infield, mound, plate circle, warning track) or grass? */
export function surfaceAt(x: number, z: number): Surface {
  const fromHome = Math.hypot(x, z);
  const spray = (Math.atan2(x, -z) * 180) / Math.PI;
  if (Math.abs(spray) <= FOUL_ANGLE && fromHome > fenceDistance(spray) - 15) return 'track';
  if (fromHome < 13) return 'dirt';
  const fromMound = Math.hypot(x, z + 59);
  if (fromMound < 9) return 'dirt';
  // The infield dirt arc, minus the grass square inside the base paths.
  if (fromMound < 95 && fromHome < 160) {
    const u = (x - z) * Math.SQRT1_2;
    const v = (-x - z) * Math.SQRT1_2;
    const onGrass = u > 5 && v > 5 && u < 85 && v < 85;
    return onGrass ? 'grass' : 'dirt';
  }
  return 'grass';
}

export class Effects {
  private readonly dust: Pool;
  private readonly glow: Pool;
  private readonly ribbon = new Ribbon();
  private readonly standSpots: THREE.Vector3[] = [];
  private flashRate = 0;
  private flashUntil = 0;
  private fireworks: Array<{ at: number; x: number; y: number; z: number; color: THREE.Color }> = [];
  private t = 0;

  constructor(scene: THREE.Scene) {
    const tex = softDot();
    this.dust = makePool(900, false, tex);
    this.glow = makePool(1400, true, tex);
    scene.add(this.dust.points, this.glow.points, this.ribbon.mesh);
    // Seats to pop camera flashes from: the outfield bleachers and both baselines.
    for (let a = -FOUL_ANGLE; a <= FOUL_ANGLE; a += 1.5) {
      const r = (a * Math.PI) / 180;
      for (const back of [20, 45, 70, 95]) {
        const d = fenceDistance(a) + back;
        this.standSpots.push(new THREE.Vector3(Math.sin(r) * d, WALL_HEIGHT + back * 0.5, -Math.cos(r) * d));
      }
    }
    for (const sgn of [-1, 1]) {
      for (let s = 40; s <= 320; s += 12) {
        for (const back of [60, 90, 120]) {
          const x = sgn * (s * Math.SQRT1_2 + back * Math.SQRT1_2);
          const z = -s * Math.SQRT1_2 + back * Math.SQRT1_2;
          this.standSpots.push(new THREE.Vector3(x, 6 + (back - 48) * 0.55, z));
        }
      }
    }
  }

  /** Dust thrown up where something hits the ground: `power` ~0.3 (a step) to 2 (a slide). */
  dustAt(p: Vec3, power = 1, surface: Surface = surfaceAt(p.x, p.z), dir?: { x: number; z: number }): void {
    const cols = DUST_COLORS[surface];
    const n = Math.round((surface === 'grass' ? 6 : 14) * power);
    for (let i = 0; i < n; i++) {
      const a = rnd(0, Math.PI * 2);
      const sp = rnd(1, 6) * power;
      spawn(this.dust, {
        x: p.x + rnd(-0.4, 0.4),
        y: Math.max(0.15, p.y) + rnd(0, 0.3),
        z: p.z + rnd(-0.4, 0.4),
        vx: Math.cos(a) * sp + (dir?.x ?? 0) * 6 * power,
        vy: rnd(1, 4) * power,
        vz: Math.sin(a) * sp + (dir?.z ?? 0) * 6 * power,
        size: surface === 'grass' ? rnd(0.25, 0.5) : rnd(0.9, 1.8) * Math.sqrt(power),
        grow: surface === 'grass' ? 0 : rnd(1.5, 3.5),
        life: surface === 'grass' ? rnd(0.5, 0.9) : rnd(0.9, 1.8),
        color: cols[i % cols.length],
        alpha: surface === 'grass' ? 0.9 : rnd(0.35, 0.6),
        drag: surface === 'grass' ? 1.5 : 2.6,
        grav: surface === 'grass' ? 14 : 1.2,
      });
    }
  }

  /** A bright flash at bat-ball contact (the bloom pass makes it glow). */
  contact(p: Vec3, quality: number): void {
    const n = Math.round(6 + quality * 14);
    for (let i = 0; i < n; i++) {
      const a = rnd(0, Math.PI * 2);
      const e = rnd(-0.6, 0.9);
      const sp = rnd(8, 26) * (0.5 + quality);
      spawn(this.glow, {
        x: p.x,
        y: p.y,
        z: p.z,
        vx: Math.cos(a) * Math.cos(e) * sp,
        vy: Math.sin(e) * sp,
        vz: Math.sin(a) * Math.cos(e) * sp,
        size: rnd(0.12, 0.28),
        grow: -0.1,
        life: rnd(0.12, 0.3),
        color: new THREE.Color('#fff2c8'),
        alpha: 1,
        drag: 6,
        grav: 0,
      });
    }
    spawn(this.glow, { x: p.x, y: p.y, z: p.z, vx: 0, vy: 0, vz: 0, size: 1.6 + quality * 2.4, grow: 6, life: 0.12, color: new THREE.Color('#fff8e8'), alpha: 0.8, drag: 0, grav: 0 });
  }

  /** Home run celebration: fireworks over the outfield and a storm of camera flashes. */
  celebrate(): void {
    this.flashes(1, 4);
    const now = this.t;
    const palette = ['#ff5a4f', '#ffd84a', '#4fc3ff', '#ffffff', '#7ee07e', '#ff8ad8'].map((c) => new THREE.Color(c));
    for (let k = 0; k < 9; k++) {
      const a = rnd(-35, 35);
      const r = (a * Math.PI) / 180;
      const d = fenceDistance(a) + rnd(60, 140);
      this.fireworks.push({ at: now + 0.2 + k * 0.32 + rnd(0, 0.2), x: Math.sin(r) * d, y: rnd(150, 230), z: -Math.cos(r) * d, color: palette[k % palette.length] });
    }
  }

  /** Camera flashes popping around the stands for a while (`rate` flashes/frame-ish). */
  flashes(rate: number, seconds: number): void {
    this.flashRate = Math.max(this.flashRate, rate);
    this.flashUntil = Math.max(this.flashUntil, this.t + seconds);
  }

  private burst(f: { x: number; y: number; z: number; color: THREE.Color }): void {
    for (let i = 0; i < 90; i++) {
      // Uniform on a sphere.
      const u = rnd(-1, 1);
      const th = rnd(0, Math.PI * 2);
      const s = Math.sqrt(1 - u * u);
      const sp = rnd(38, 52);
      spawn(this.glow, {
        x: f.x,
        y: f.y,
        z: f.z,
        vx: s * Math.cos(th) * sp,
        vy: u * sp,
        vz: s * Math.sin(th) * sp,
        size: rnd(2.2, 3.4),
        grow: -0.6,
        life: rnd(1.3, 2.0),
        color: f.color,
        alpha: 1,
        drag: 1.4,
        grav: 9,
      });
    }
  }

  trail(p: Vec3 | null): void {
    if (p) this.ribbon.push(p);
    else this.ribbon.clear();
  }

  update(dt: number, camera: THREE.PerspectiveCamera, viewportHeight: number): void {
    this.t += dt;
    // Point sizes are in world units: scale to pixels for this camera and screen.
    const scale = viewportHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    (this.dust.points.material as THREE.ShaderMaterial).uniforms.scale.value = scale;
    (this.glow.points.material as THREE.ShaderMaterial).uniforms.scale.value = scale;
    if (this.t < this.flashUntil) {
      const n = Math.floor(this.flashRate * 2.5 + Math.random());
      for (let i = 0; i < n; i++) {
        const s = this.standSpots[Math.floor(Math.random() * this.standSpots.length)];
        spawn(this.glow, { x: s.x + rnd(-6, 6), y: s.y + rnd(-3, 3), z: s.z + rnd(-6, 6), vx: 0, vy: 0, vz: 0, size: rnd(1.4, 2.6), grow: 0, life: 0.09, color: new THREE.Color('#ffffff'), alpha: 1, drag: 0, grav: 0 });
      }
    } else {
      this.flashRate = 0;
    }
    if (this.fireworks.length) {
      const due = this.fireworks.filter((f) => f.at <= this.t);
      this.fireworks = this.fireworks.filter((f) => f.at > this.t);
      for (const f of due) this.burst(f);
    }
    step(this.dust, dt);
    step(this.glow, dt);
    this.ribbon.update(camera);
  }
}
