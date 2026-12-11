import * as THREE from 'three';
import { edgeTable, triTable } from 'three/addons/objects/MarchingCubes.js';

/**
 * One smooth, continuous body for a player (torso, hips, arms to the wrists, legs to the
 * ankles, neck), skinned to a 10-bone skeleton. The shape is a smooth union of rounded
 * primitives (a signed distance field), meshed once per build with marching cubes.
 */

export const BONE_NAMES = ['pelvis', 'chest', 'upperR', 'upperL', 'foreR', 'foreL', 'thighR', 'thighL', 'shinR', 'shinL'] as const;
export type BoneName = (typeof BONE_NAMES)[number];
const B = Object.fromEntries(BONE_NAMES.map((n, i) => [n, i])) as Record<BoneName, number>;

export interface BindJoints {
  pelvis: THREE.Vector3;
  chest: THREE.Vector3;
  shoulder: { R: THREE.Vector3; L: THREE.Vector3 };
  elbow: { R: THREE.Vector3; L: THREE.Vector3 };
  wrist: { R: THREE.Vector3; L: THREE.Vector3 };
  hip: { R: THREE.Vector3; L: THREE.Vector3 };
  knee: { R: THREE.Vector3; L: THREE.Vector3 };
  ankle: { R: THREE.Vector3; L: THREE.Vector3 };
}

export interface BodyData {
  geometry: THREE.BufferGeometry;
}

type SDF = (x: number, y: number, z: number) => number;

interface Prim {
  bone: number;
  f: SDF;
  min: THREE.Vector3;
  max: THREE.Vector3;
}

const SMOOTH = 0.07;

function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

/** Inigo Quilez's round cone: a capsule tapering from radius r1 at a to r2 at b. */
function roundCone(a: THREE.Vector3, b: THREE.Vector3, r1: number, r2: number): SDF {
  const bx = b.x - a.x;
  const by = b.y - a.y;
  const bz = b.z - a.z;
  const l2 = bx * bx + by * by + bz * bz;
  const rr = r1 - r2;
  const a2 = l2 - rr * rr;
  const il2 = 1 / l2;
  return (x, y, z) => {
    const px = x - a.x;
    const py = y - a.y;
    const pz = z - a.z;
    const yy = px * bx + py * by + pz * bz;
    const zz = yy - l2;
    const qx = px * l2 - bx * yy;
    const qy = py * l2 - by * yy;
    const qz = pz * l2 - bz * yy;
    const x2 = qx * qx + qy * qy + qz * qz;
    const y2 = yy * yy * l2;
    const z2 = zz * zz * l2;
    const k = Math.sign(rr) * rr * rr * x2;
    if (Math.sign(zz) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - r2;
    if (Math.sign(yy) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - r1;
    return (Math.sqrt(x2 * a2 * il2) + yy * rr) * il2 - r1;
  };
}

/** Approximate ellipsoid distance. */
function ellipsoid(c: THREE.Vector3, r: THREE.Vector3): SDF {
  return (x, y, z) => {
    const px = (x - c.x) / r.x;
    const py = (y - c.y) / r.y;
    const pz = (z - c.z) / r.z;
    const k0 = Math.sqrt(px * px + py * py + pz * pz);
    const k1 = Math.sqrt((px / r.x) ** 2 + (py / r.y) ** 2 + (pz / r.z) ** 2);
    return k1 > 1e-9 ? (k0 * (k0 - 1)) / k1 : -Math.min(r.x, r.y, r.z);
  };
}

/** Torso: an elliptical lathe (narrow waist, broad chest, sloping shoulders). y is chest-space. */
function torso(chest: THREE.Vector3, bw: number): SDF {
  const prof: Array<[number, number]> = [
    [-0.12, 0.5],
    [0.15, 0.5],
    [0.4, 0.53],
    [0.8, 0.6],
    [1.2, 0.72],
    [1.45, 0.78],
    [1.62, 0.75],
    [1.76, 0.6],
    [1.86, 0.34],
    [1.9, 0.0],
  ];
  const r = (ly: number): number => {
    if (ly <= prof[0][0]) return prof[0][1];
    for (let i = 1; i < prof.length; i++) {
      if (ly <= prof[i][0]) {
        const [y0, r0] = prof[i - 1];
        const [y1, r1] = prof[i];
        const t = (ly - y0) / (y1 - y0);
        const s = t * t * (3 - 2 * t);
        return r0 + (r1 - r0) * s;
      }
    }
    return 0;
  };
  const sx = bw;
  const sz = 0.62 * bw;
  return (x, y, z) => {
    const ly = y - chest.y;
    const q = Math.sqrt((x / sx) ** 2 + (z / sz) ** 2);
    const d = (q - r(ly)) * sz;
    return Math.max(d, prof[0][0] - ly, ly - 1.9);
  };
}

function prim(bone: number, f: SDF, min: THREE.Vector3, max: THREE.Vector3): Prim {
  return { bone, f, min: min.clone().subScalar(SMOOTH + 0.05), max: max.clone().addScalar(SMOOTH + 0.05) };
}

function capsuleBox(a: THREE.Vector3, b: THREE.Vector3, r: number): [THREE.Vector3, THREE.Vector3] {
  return [new THREE.Vector3(Math.min(a.x, b.x) - r, Math.min(a.y, b.y) - r, Math.min(a.z, b.z) - r), new THREE.Vector3(Math.max(a.x, b.x) + r, Math.max(a.y, b.y) + r, Math.max(a.z, b.z) + r)];
}

function buildPrims(j: BindJoints, bw: number, lw: number): Prim[] {
  const P: Prim[] = [];
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const cone = (bone: number, a: THREE.Vector3, b: THREE.Vector3, r1: number, r2: number) => {
    const [mn, mx] = capsuleBox(a, b, Math.max(r1, r2));
    P.push(prim(bone, roundCone(a, b, r1, r2), mn, mx));
  };
  const ell = (bone: number, c: THREE.Vector3, r: THREE.Vector3) => {
    P.push(prim(bone, ellipsoid(c, r), c.clone().sub(r), c.clone().add(r)));
  };
  const pc = j.pelvis;
  const cc = j.chest;
  // Pelvis: hips and glutes.
  ell(B.pelvis, v(0, pc.y + 0.12, 0), v(0.5 * bw, 0.32, 0.32 * bw));
  for (const s of [-1, 1]) ell(B.pelvis, v(s * 0.2 * bw, pc.y + 0.0, -0.13 * bw), v(0.24 * bw, 0.27, 0.2 * bw));
  // Chest: torso, pecs, trapezius, neck.
  P.push(prim(B.chest, torso(cc, bw), v(-0.8 * bw, cc.y - 0.15, -0.5 * bw), v(0.8 * bw, cc.y + 1.95, 0.5 * bw)));
  for (const s of [-1, 1]) ell(B.chest, v(s * 0.25 * bw, cc.y + 1.3, 0.3 * bw), v(0.26 * bw, 0.17, 0.16 * bw));
  for (const side of ['R', 'L'] as const) {
    const sh = j.shoulder[side];
    cone(B.chest, v(0, cc.y + 1.76, -0.08), v(sh.x * 0.8, sh.y + 0.1, -0.04), 0.2, 0.13);
  }
  cone(B.chest, v(0, cc.y + 1.7, -0.02), v(0, cc.y + 2.12, 0.0), 0.21, 0.175);
  // Arms and legs.
  for (const side of ['R', 'L'] as const) {
    const out = side === 'R' ? -1 : 1;
    const upper = side === 'R' ? B.upperR : B.upperL;
    const fore = side === 'R' ? B.foreR : B.foreL;
    const thigh = side === 'R' ? B.thighR : B.thighL;
    const shin = side === 'R' ? B.shinR : B.shinL;
    const sh = j.shoulder[side];
    const el = j.elbow[side];
    const wr = j.wrist[side];
    const ua = el.clone().sub(sh);
    const fa = wr.clone().sub(el);
    // Deltoid, biceps, forearm.
    ell(upper, sh.clone().add(v(out * 0.04, -0.03, 0)), v(0.21 * lw, 0.23 * lw, 0.2 * lw));
    const bic = sh.clone().addScaledVector(ua, 0.45);
    cone(upper, sh, bic, 0.2 * lw, 0.175 * lw);
    cone(upper, bic, el, 0.175 * lw, 0.13 * lw);
    const fm = el.clone().addScaledVector(fa, 0.28);
    cone(fore, el, fm, 0.14 * lw, 0.158 * lw);
    cone(fore, fm, wr, 0.158 * lw, 0.098 * lw);
    // Quads, knee, calf.
    const hp = j.hip[side];
    const kn = j.knee[side];
    const an = j.ankle[side];
    const th = kn.clone().sub(hp);
    const sn = an.clone().sub(kn);
    const tq = hp.clone().addScaledVector(th, 0.32);
    // Baseball pants are roomy through the thigh and knee.
    cone(thigh, hp, tq, 0.31 * lw, 0.295 * lw);
    cone(thigh, tq, kn, 0.295 * lw, 0.21 * lw);
    const calf = kn.clone().addScaledVector(sn, 0.3).add(v(0, 0, -0.04));
    cone(shin, kn, calf, 0.21 * lw, 0.19 * lw);
    cone(shin, calf, an, 0.19 * lw, 0.115 * lw);
  }
  return P;
}

function evalPrims(P: Prim[], x: number, y: number, z: number): number {
  let d = 1e9;
  for (let i = 0; i < P.length; i++) {
    const p = P[i];
    if (x < p.min.x || y < p.min.y || z < p.min.z || x > p.max.x || y > p.max.y || z > p.max.z) continue;
    d = smin(d, p.f(x, y, z), SMOOTH);
  }
  return d;
}

// Bourke's corner offsets and the corners each edge joins.
const CORNERS = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
  [0, 1, 1],
];
const EDGES = [
  [0, 1],
  [1, 2],
  [3, 2],
  [0, 3],
  [4, 5],
  [5, 6],
  [7, 6],
  [4, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

/** Marching cubes over a distance field: positions and raw triangles (shared vertices). */
function polygonize(f: SDF, min: THREE.Vector3, max: THREE.Vector3, step: number): { pos: number[]; tris: number[] } {
  const nx = Math.ceil((max.x - min.x) / step) + 1;
  const ny = Math.ceil((max.y - min.y) / step) + 1;
  const nz = Math.ceil((max.z - min.z) / step) + 1;
  const field = new Float32Array(nx * ny * nz);
  const idx = (ix: number, iy: number, iz: number) => ix + iy * nx + iz * nx * ny;
  for (let iz = 0; iz < nz; iz++) {
    const z = min.z + iz * step;
    for (let iy = 0; iy < ny; iy++) {
      const y = min.y + iy * step;
      for (let ix = 0; ix < nx; ix++) field[idx(ix, iy, iz)] = f(min.x + ix * step, y, z);
    }
  }
  const edgeVert = new Int32Array(nx * ny * nz * 3).fill(-1);
  const pos: number[] = [];
  const tris: number[] = [];
  const vertOnEdge = (ix: number, iy: number, iz: number, e: number): number => {
    const [c1, c2] = EDGES[e];
    const a = CORNERS[c1];
    const b = CORNERS[c2];
    const ax = ix + a[0];
    const ay = iy + a[1];
    const az = iz + a[2];
    const axis = b[0] !== a[0] ? 0 : b[1] !== a[1] ? 1 : 2;
    const key = idx(ax, ay, az) * 3 + axis;
    if (edgeVert[key] >= 0) return edgeVert[key];
    const f1 = field[idx(ax, ay, az)];
    const f2 = field[idx(ix + b[0], iy + b[1], iz + b[2])];
    const t = f1 / (f1 - f2);
    const vi = pos.length / 3;
    pos.push(min.x + (ax + (axis === 0 ? t : 0)) * step, min.y + (ay + (axis === 1 ? t : 0)) * step, min.z + (az + (axis === 2 ? t : 0)) * step);
    edgeVert[key] = vi;
    return vi;
  };
  for (let iz = 0; iz < nz - 1; iz++) {
    for (let iy = 0; iy < ny - 1; iy++) {
      for (let ix = 0; ix < nx - 1; ix++) {
        let ci = 0;
        for (let c = 0; c < 8; c++) {
          const o = CORNERS[c];
          if (field[idx(ix + o[0], iy + o[1], iz + o[2])] < 0) ci |= 1 << c;
        }
        if (edgeTable[ci] === 0) continue;
        const base = ci * 16;
        for (let t = 0; triTable[base + t] !== -1; t += 3) {
          tris.push(vertOnEdge(ix, iy, iz, triTable[base + t]), vertOnEdge(ix, iy, iz, triTable[base + t + 1]), vertOnEdge(ix, iy, iz, triTable[base + t + 2]));
        }
      }
    }
  }
  return { pos, tris };
}

/** Normals from the field's gradient, triangles turned to face out. */
function finishMesh(f: SDF, pos: number[], tris: number[]): { normals: Float32Array; index: number[] } {
  const n = pos.length / 3;
  const normals = new Float32Array(n * 3);
  const e = 0.004;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    const gx = f(x + e, y, z) - f(x - e, y, z);
    const gy = f(x, y + e, z) - f(x, y - e, z);
    const gz = f(x, y, z + e) - f(x, y, z - e);
    const gl = Math.hypot(gx, gy, gz) || 1;
    normals[i * 3] = gx / gl;
    normals[i * 3 + 1] = gy / gl;
    normals[i * 3 + 2] = gz / gl;
  }
  const index: number[] = [];
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  for (let t = 0; t < tris.length; t += 3) {
    let [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    if (a === b || b === c || a === c) continue;
    va.fromArray(pos, a * 3);
    vb.fromArray(pos, b * 3);
    vc.fromArray(pos, c * 3);
    const fn = vb.sub(va).cross(vc.sub(va));
    const sx = normals[a * 3] + normals[b * 3] + normals[c * 3];
    const sy = normals[a * 3 + 1] + normals[b * 3 + 1] + normals[c * 3 + 1];
    const sz = normals[a * 3 + 2] + normals[b * 3 + 2] + normals[c * 3 + 2];
    if (fn.x * sx + fn.y * sy + fn.z * sz < 0) [b, c] = [c, b];
    index.push(a, b, c);
  }
  return { normals, index };
}

// ---------------------------------------------------------------------------
// Head

/** Where the face features sit, in the head's own space (origin at the neck pivot, face toward +z). */
export const FACE = {
  eyeY: 0.41,
  eyeX: 0.128,
  eyeZ: 0.335,
  socketZ: 0.37,
};

let headGeo: THREE.BufferGeometry | null = null;

/**
 * A sculpted head: skull, jaw and chin, cheekbones, a brow ridge, a nose with a bridge and
 * nostrils, lips, eye sockets and ears, blended into one smooth surface.
 */
export function headGeometry(): THREE.BufferGeometry {
  if (headGeo) return headGeo;
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const parts: SDF[] = [
    ellipsoid(v(0, 0.44, -0.03), v(0.345, 0.37, 0.39)),
    ellipsoid(v(0, 0.19, 0.06), v(0.27, 0.27, 0.3)),
    ellipsoid(v(0, 0.06, 0.2), v(0.12, 0.09, 0.11)),
    ellipsoid(v(-0.19, 0.32, 0.21), v(0.1, 0.08, 0.1)),
    ellipsoid(v(0.19, 0.32, 0.21), v(0.1, 0.08, 0.1)),
    roundCone(v(-0.2, 0.46, 0.3), v(0.2, 0.46, 0.3), 0.055, 0.055),
    roundCone(v(0, 0.43, 0.36), v(0, 0.27, 0.43), 0.032, 0.05),
    ellipsoid(v(0, 0.27, 0.39), v(0.075, 0.045, 0.05)),
    ellipsoid(v(0, 0.2, 0.33), v(0.085, 0.026, 0.045)),
    ellipsoid(v(0, 0.165, 0.325), v(0.075, 0.03, 0.045)),
    ellipsoid(v(-0.355, 0.36, -0.02), v(0.05, 0.1, 0.075)),
    ellipsoid(v(0.355, 0.36, -0.02), v(0.05, 0.1, 0.075)),
  ];
  const sockets = [v(-FACE.eyeX, FACE.eyeY, FACE.socketZ), v(FACE.eyeX, FACE.eyeY, FACE.socketZ)];
  const f: SDF = (x, y, z) => {
    let d = 1e9;
    for (const p of parts) d = smin(d, p(x, y, z), 0.06);
    // Carve the eye sockets (smooth subtraction).
    for (const c of sockets) {
      const s = Math.hypot(x - c.x, y - c.y, z - c.z) - 0.068;
      const h = Math.max(0.035 - Math.abs(-d - s), 0) / 0.035;
      d = Math.max(d, -s) + h * h * 0.035 * 0.25;
    }
    return d;
  };
  const { pos, tris } = polygonize(f, v(-0.45, -0.1, -0.5), v(0.45, 0.88, 0.52), 0.02);
  const { normals, index } = finishMesh(f, pos, tris);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setIndex(index);
  geo.computeBoundingSphere();
  headGeo = geo;
  return geo;
}

let shoeGeo: THREE.BufferGeometry | null = null;

/** A cleat: heel, toe box, ankle collar and sole (origin at the ankle, toe toward +z, ground at y = -0.12). */
export function shoeGeometry(): THREE.BufferGeometry {
  if (shoeGeo) return shoeGeo;
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const upper: SDF[] = [
    ellipsoid(v(0, -0.02, -0.06), v(0.135, 0.1, 0.15)),
    ellipsoid(v(0, -0.045, 0.42), v(0.145, 0.08, 0.2)),
    roundCone(v(0, -0.01, -0.03), v(0, -0.04, 0.38), 0.13, 0.12),
    roundCone(v(0, 0.0, -0.03), v(0, 0.13, -0.05), 0.13, 0.115),
  ];
  const sole = ellipsoid(v(0, -0.095, 0.21), v(0.15, 0.04, 0.44));
  const f: SDF = (x, y, z) => {
    let d = 1e9;
    for (const p of upper) d = smin(d, p(x, y, z), 0.05);
    d = smin(d, sole(x, y, z), 0.015);
    return Math.max(d, -0.122 - y);
  };
  const { pos, tris } = polygonize(f, v(-0.2, -0.14, -0.26), v(0.2, 0.26, 0.7), 0.018);
  const { normals, index } = finishMesh(f, pos, tris);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setIndex(index);
  geo.computeBoundingSphere();
  shoeGeo = geo;
  return geo;
}

/** Black leather upper, a team-colour swoosh on the sides, a lighter sole edge. */
export function shoeMaterial(accent: string): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.45, clearcoat: 0.5, clearcoatRoughness: 0.35 });
  const uniforms = { uAccent: { value: new THREE.Color(accent) } };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vShoe;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvShoe = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vShoe;\nuniform vec3 uAccent;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          vec3 p = vShoe;
          vec3 col = vec3(0.045);
          if (p.y < -0.075) col = vec3(0.82, 0.8, 0.76);
          if (p.y < -0.105) col = vec3(0.12);
          // Swoosh: a curved stripe along each side, rising toward the heel.
          float line = p.y - (-0.03 + (0.25 - p.z) * 0.16);
          float sw = step(0.09, abs(p.x)) * smoothstep(0.022, 0.012, abs(line)) * step(-0.1, p.z) * step(p.z, 0.42);
          col = mix(col, uAccent, sw);
          diffuseColor.rgb = col;
        }`,
      );
  };
  m.customProgramCacheKey = () => 'shoe';
  return m;
}

// ---------------------------------------------------------------------------
// Hands and gloves

/** A rigid mesh from a distance field (cached by key). */
const rigidCache = new Map<string, THREE.BufferGeometry>();
function rigidMesh(key: string, f: SDF, min: THREE.Vector3, max: THREE.Vector3, step: number): THREE.BufferGeometry {
  const hit = rigidCache.get(key);
  if (hit) return hit;
  const { pos, tris } = polygonize(f, min, max, step);
  const { normals, index } = finishMesh(f, pos, tris);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setIndex(index);
  geo.computeBoundingSphere();
  rigidCache.set(key, geo);
  return geo;
}

/** How a hand is held: wrapped round a bat handle, a loose fist, or relaxed and open. */
export type HandShape = 'bat' | 'fist' | 'relaxed';

/** Where a bat handle runs through a 'bat' hand (in the hand's own space, along Z). */
export const HAND_GRIP = new THREE.Vector3(0.098, -0.285, 0);

/**
 * A hand at life size (about 7 in from wrist to fingertip), origin at the wrist, fingers
 * toward -Y, the palm facing +X and the thumb toward +Z: a palm that widens to the knuckles,
 * thenar and hypothenar pads, four jointed fingers and a thumb.
 */
export function handGeometry(shape: HandShape): THREE.BufferGeometry {
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  // Palm: a rounded slab, narrower toward the wrist.
  const palmSlab: SDF = (x, y, z) => {
    const t = Math.min(1, Math.max(0, (y + 0.25) / 0.23));
    const zs = 1 - 0.22 * t * t * (3 - 2 * t);
    const qx = Math.abs(x) - 0.02;
    const qy = Math.abs(y + 0.165) - 0.12;
    const qz = Math.abs(z / zs) - 0.096;
    const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
    return out + Math.min(Math.max(qx, qy, qz), 0) - 0.028;
  };
  const palm: SDF[] = [
    palmSlab,
    ellipsoid(v(0.03, -0.11, 0.06), v(0.035, 0.075, 0.05)), // thenar pad
    ellipsoid(v(0.026, -0.16, -0.085), v(0.028, 0.1, 0.035)), // hypothenar pad
    ellipsoid(v(0, 0.01, 0), v(0.058, 0.08, 0.088)), // wrist
  ];
  // Fingers, index (toward the thumb) to pinky: knuckle, phalanx lengths, radii, and the
  // relaxed hand's flexion at each joint and its spread.
  const fingers = [
    { k: v(0, -0.29, 0.087), len: [0.112, 0.068, 0.058], r: [0.03, 0.028, 0.026, 0.023], flex: [0.2, 0.35, 0.2], spread: 0.1 },
    { k: v(0, -0.3, 0.029), len: [0.122, 0.077, 0.062], r: [0.031, 0.029, 0.027, 0.024], flex: [0.28, 0.45, 0.25], spread: 0.03 },
    { k: v(0, -0.292, -0.029), len: [0.115, 0.074, 0.06], r: [0.03, 0.028, 0.026, 0.023], flex: [0.36, 0.55, 0.3], spread: -0.05 },
    { k: v(0, -0.27, -0.086), len: [0.09, 0.056, 0.052], r: [0.027, 0.025, 0.023, 0.02], flex: [0.45, 0.65, 0.35], spread: -0.14 },
  ];
  // Joint flexion for a loose fist, and for fingers wrapped up and over a bat handle (which
  // then runs through HAND_GRIP).
  const FIST = [1.45, 1.7, 0.9];
  const BAT = [1.05, 1.28, 1.0];
  const segs: SDF[] = [];
  for (const fg of fingers) {
    // Bend at each joint toward the palm (+X), starting straight down (-Y).
    const flex = shape === 'fist' ? FIST : shape === 'bat' ? BAT : fg.flex;
    const spread = shape === 'relaxed' ? fg.spread : 0;
    const pts = [fg.k.clone()];
    let ang = -Math.PI / 2;
    fg.len.forEach((len, i) => {
      ang += flex[i];
      pts.push(pts[i].clone().add(v(Math.cos(ang) * len, Math.sin(ang) * len, Math.sin(spread) * len)));
    });
    for (let i = 0; i < 3; i++) segs.push(roundCone(pts[i], pts[i + 1], fg.r[i], fg.r[i + 1]));
  }
  // Thumb: from the base of the palm, round over the handle, across the fingers or relaxed.
  const t0 = v(0.015, -0.05, 0.08);
  const thumb = {
    bat: [v(0.062, -0.16, 0.115), v(0.1, -0.215, 0.11), v(0.15, -0.245, 0.095)],
    fist: [v(0.07, -0.15, 0.115), v(0.135, -0.2, 0.1), v(0.165, -0.25, 0.055)],
    relaxed: [v(0.06, -0.14, 0.14), v(0.085, -0.21, 0.16), v(0.1, -0.265, 0.165)],
  }[shape];
  const tr = [0.034, 0.03, 0.027, 0.023];
  const thumbSegs = [t0, ...thumb].slice(0, 3).map((p, i) => roundCone(p, thumb[i], tr[i], tr[i + 1]));
  const f: SDF = (x, y, z) => {
    let d = 1e9;
    for (const p of palm) d = smin(d, p(x, y, z), 0.03);
    // Fingers stay separate from one another but blend into the palm.
    let fd = 1e9;
    for (const s of segs) fd = Math.min(fd, s(x, y, z));
    d = smin(d, fd, 0.014);
    let td = 1e9;
    for (const s of thumbSegs) td = Math.min(td, s(x, y, z));
    return smin(d, td, 0.025);
  };
  return rigidMesh(`hand|${shape}`, f, v(-0.085, -0.62, -0.17), v(0.215, 0.11, 0.22), 0.009);
}

/**
 * A fielder's glove, origin at the wrist, fingers toward +Y, the pocket facing +Z and the
 * thumb toward +X: a padded heel, four finger stalls fanning out, the thumb, webbing
 * between them, and a pocket.
 */
export function gloveGeometry(): THREE.BufferGeometry {
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const parts: SDF[] = [
    ellipsoid(v(-0.02, 0.1, 0.0), v(0.21, 0.2, 0.085)),
    ellipsoid(v(-0.02, -0.07, -0.01), v(0.15, 0.07, 0.085)),
  ];
  const stalls = [
    { x: 0.08, tip: 0.6, tilt: 0.05 },
    { x: -0.02, tip: 0.63, tilt: -0.01 },
    { x: -0.11, tip: 0.59, tilt: -0.07 },
    { x: -0.19, tip: 0.5, tilt: -0.13 },
  ];
  for (const st of stalls) {
    parts.push(roundCone(v(st.x * 0.9, 0.2, 0), v(st.x + st.tilt, st.tip, 0.05), 0.065, 0.056));
  }
  // Thumb stall.
  parts.push(roundCone(v(0.15, 0.02, 0.01), v(0.29, 0.38, 0.06), 0.07, 0.056));
  // Webbing: a thick latticed panel between thumb and index.
  parts.push(ellipsoid(v(0.2, 0.42, 0.035), v(0.085, 0.15, 0.028)));
  const pocket = ellipsoid(v(0.0, 0.2, 0.11), v(0.15, 0.2, 0.075));
  const f: SDF = (x, y, z) => {
    let d = 1e9;
    for (const p of parts) d = smin(d, p(x, y, z), 0.04);
    // Scoop out the pocket (smooth subtraction).
    const s = pocket(x, y, z);
    const h = Math.max(0.03 - Math.abs(-d - s), 0) / 0.03;
    return Math.max(d, -s) + h * h * 0.03 * 0.25;
  };
  return rigidMesh('glove', f, v(-0.36, -0.2, -0.14), v(0.42, 0.74, 0.16), 0.014);
}

/** Leather: grain, a darker pocket and webbing, laces around the rim and between the fingers. */
export function gloveMaterial(color: string): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.55, clearcoat: 0.35, clearcoatRoughness: 0.45 });
  const uniforms = { uLeather: { value: new THREE.Color(color) } };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vG;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvG = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vG;\nuniform vec3 uLeather;\nfloat gh(vec3 p){ return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          vec3 p = vG;
          vec3 col = uLeather * mix(0.9, 1.04, gh(floor(p * 260.0)));
          // Pocket and palm face a shade darker, broken in.
          float pocket = smoothstep(0.02, 0.07, p.z) * smoothstep(0.24, 0.12, length((p.xy - vec2(0.0, 0.2)) / vec2(1.0, 1.3)));
          col *= 1.0 - 0.18 * pocket;
          // Webbing: a woven lattice between the thumb and index finger.
          vec2 w = (p.xy - vec2(0.2, 0.42)) / vec2(0.085, 0.15);
          if (dot(w, w) < 1.0 && abs(p.z - 0.035) < 0.03) {
            float lat = step(0.55, fract(p.x * 55.0)) + step(0.55, fract(p.y * 55.0));
            col = mix(uLeather * 0.62, uLeather * 0.8, clamp(lat, 0.0, 1.0));
          }
          // Laces: rawhide loops around the finger tips and down between the stalls.
          float tip = smoothstep(0.012, 0.0, abs(length(p.xy - vec2(-0.03, 0.32)) - 0.31)) * step(0.44, p.y);
          float lace = tip * step(0.5, fract(p.x * 30.0 + p.y * 30.0));
          col = mix(col, uLeather * 0.55 + vec3(0.06, 0.04, 0.02), lace);
          // Stitching along the back of the fingers.
          float stitch = step(p.z, -0.035) * step(0.25, p.y) * step(0.8, fract(p.y * 60.0));
          col = mix(col, vec3(0.86, 0.8, 0.66), stitch * 0.5);
          diffuseColor.rgb = col;
        }`,
      );
  };
  m.customProgramCacheKey = () => 'glove';
  return m;
}

/** A batting glove: team colour, a light wrist strap, seams and a darker palm. */
export function battingGloveMaterial(accent: string): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.6, sheen: 0.4, sheenRoughness: 0.6, sheenColor: new THREE.Color('#ffffff') });
  const uniforms = { uAccent: { value: new THREE.Color(accent) } };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vH;\nvarying vec3 vHN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvH = position;\nvHN = normal;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vH;\nvarying vec3 vHN;\nuniform vec3 uAccent;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          vec3 p = vH;
          vec3 col = uAccent;
          // Palm leather, a darker worn shade, on the flat of the palm only (not the backs of
          // curled fingers, which also sit on the palm side of a fist).
          float palm = smoothstep(0.2, 0.6, normalize(vHN).x) * smoothstep(0.085, 0.06, p.x) * smoothstep(-0.06, -0.1, p.y);
          col = mix(col, uAccent * 0.42 + vec3(0.04), palm);
          // Seams across the knuckles and down the back of the hand.
          float seam = smoothstep(0.007, 0.0, abs(p.y + 0.3)) * step(p.x, 0.0);
          seam += smoothstep(0.005, 0.0, abs(p.z)) * step(p.x, -0.035) * step(-0.27, p.y) * step(p.y, -0.12);
          col *= 1.0 - 0.3 * clamp(seam, 0.0, 1.0);
          // Wrist strap: a light band with soft edges, then the darker cuff.
          float strap = smoothstep(-0.13, -0.12, p.y) * smoothstep(-0.07, -0.08, p.y);
          col = mix(col, vec3(0.86, 0.86, 0.84), strap);
          col = mix(col, uAccent * 0.8, smoothstep(-0.08, -0.07, p.y));
          diffuseColor.rgb = col;
        }`,
      );
  };
  m.customProgramCacheKey = () => 'batglove';
  return m;
}

/**
 * A batting helmet in the head's own space (origin at the neck pivot, face toward +z): a
 * rounded shell whose bottom edge rises over the ears, a single jaw flap on the side facing
 * the pitcher (+X), and a short visor.
 */
export function helmetGeometry(): THREE.BufferGeometry {
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const shell = ellipsoid(v(0, 0.47, -0.03), v(0.43, 0.41, 0.47));
  const flap = ellipsoid(v(0.355, 0.27, 0.03), v(0.07, 0.19, 0.17));
  const jaw = roundCone(v(0.34, 0.2, 0.08), v(0.28, 0.13, 0.22), 0.05, 0.035);
  const visor = ellipsoid(v(0, 0.425, 0.33), v(0.3, 0.028, 0.18));
  const f: SDF = (x, y, z) => {
    // The shell's lower edge: low at the back, rising over the ears to the brow.
    const edge = 0.33 + 0.12 * z + 0.06 * Math.max(0, Math.abs(x) - 0.25);
    let d = Math.max(shell(x, y, z), edge - y);
    d = smin(d, flap(x, y, z), 0.04);
    d = smin(d, jaw(x, y, z), 0.03);
    d = smin(d, Math.max(visor(x, y, z), 0.2 - z), 0.02);
    return d;
  };
  return rigidMesh('helmet', f, v(-0.48, 0.05, -0.54), v(0.48, 0.92, 0.54), 0.014);
}

/** Glossy helmet: team colour, a darker vent row on top and a lighter trim along the edge. */
export function helmetMaterial(color: string): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.25, clearcoat: 1, clearcoatRoughness: 0.08 });
  const uniforms = { uShell: { value: new THREE.Color(color) } };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHm;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHm = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHm;\nuniform vec3 uShell;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          vec3 p = vHm;
          vec3 col = uShell;
          // Vents: two rows of slots over the crown.
          vec2 q = vec2(abs(p.x) - 0.12, p.z + 0.08);
          if (p.y > 0.78 && abs(q.x) < 0.035 && abs(fract(q.y * 6.0) - 0.5) < 0.18 && abs(p.z + 0.08) < 0.3) col *= 0.25;
          // A rubber trim around the bottom edge and the flap.
          float edge = 0.33 + 0.12 * p.z + 0.06 * max(0.0, abs(p.x) - 0.25);
          if (p.y < edge + 0.025 && p.x < 0.3) col = vec3(0.06);
          diffuseColor.rgb = col;
        }`,
      );
  };
  m.customProgramCacheKey = () => 'helmet';
  return m;
}

export interface HeadLook {
  skin: string;
  hair: string;
  hairStyle: 'none' | 'buzz' | 'short' | 'long' | 'curly';
  facialHair: 'none' | 'stubble' | 'mustache' | 'goatee' | 'beard';
  eyeBlack: boolean;
}

/** Skin with hair, beard, brows, lips and eye black painted on per pixel. */
export function headMaterial(look: HeadLook): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.55, sheen: 0.35, sheenRoughness: 0.5, sheenColor: new THREE.Color(look.skin).multiplyScalar(1.2) });
  const styles = { none: 0, buzz: 1, short: 2, long: 3, curly: 4 };
  const beards = { none: 0, stubble: 1, mustache: 2, goatee: 3, beard: 4 };
  const uniforms = {
    uSkin: { value: new THREE.Color(look.skin) },
    uHair: { value: new THREE.Color(look.hair) },
    uStyle: { value: styles[look.hairStyle] },
    uBeard: { value: beards[look.facialHair] },
    uEyeBlack: { value: look.eyeBlack ? 1 : 0 },
  };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHead;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHead = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vHead;
        uniform vec3 uSkin, uHair;
        uniform float uStyle, uBeard, uEyeBlack;
        float hh(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float hairAmt = 0.0;
        {
          vec3 p = vHead;
          float ax = abs(p.x);
          vec3 col = uSkin;
          // Warmer cheeks and lips, a little shadow under the brow.
          col = mix(col, col * vec3(1.08, 0.9, 0.88), smoothstep(0.12, 0.0, length(vec2(ax - 0.19, p.y - 0.29))) * 0.5 * step(0.15, p.z));
          col *= 1.0 - 0.12 * smoothstep(0.06, 0.0, abs(p.y - 0.385)) * step(0.25, p.z) * step(ax, 0.22);
          float grain = hh(floor(p * 140.0));
          // Hair under the cap: back and sides, sideburns.
          float back = step(p.z, 0.14) * smoothstep(0.24, 0.3, p.y) * step(p.y, 0.6);
          float burn = step(0.29, ax) * step(-0.06, p.z) * step(p.z, 0.16) * step(0.3, p.y);
          float ear = smoothstep(0.1, 0.06, length(vec3((ax - 0.355) * 1.6, p.y - 0.36, p.z + 0.02)));
          float hairM = max(back, burn) * (1.0 - ear);
          if (uStyle > 2.5 && uStyle < 3.5) hairM = max(hairM, step(p.z, -0.05) * smoothstep(0.0, 0.08, p.y));
          float hairDen = uStyle < 0.5 ? 0.0 : uStyle < 1.5 ? 0.55 : 1.0;
          hairM *= hairDen * (uStyle > 3.5 ? mix(0.75, 1.0, grain) : mix(0.85, 1.0, grain));
          // Facial hair.
          float jaw = step(-0.08, p.z) * smoothstep(0.31, 0.27, p.y) * (1.0 - smoothstep(0.08, 0.02, abs(p.y - 0.18)) * step(ax, 0.1) * step(0.28, p.z));
          float stache = step(ax, 0.11) * step(0.205, p.y) * step(p.y, 0.24) * step(0.3, p.z);
          float chinM = step(ax, 0.1) * step(p.y, 0.15) * step(0.12, p.z);
          float beardM = uBeard < 0.5 ? 0.0 : uBeard < 1.5 ? jaw * 0.38 : uBeard < 2.5 ? stache : uBeard < 3.5 ? max(stache, chinM) : max(jaw, stache);
          beardM *= mix(0.8, 1.0, grain);
          hairAmt = max(hairM, beardM);
          col = mix(col, uHair, hairAmt);
          // Brows.
          float brow = step(0.05, ax) * step(ax, 0.2) * smoothstep(0.022, 0.0, abs(p.y - (0.475 - (ax - 0.12) * 0.12))) * step(0.27, p.z);
          col = mix(col, uHair * 0.9, brow);
          // Lips and the line between them.
          float lips = step(ax, 0.085) * step(0.15, p.y) * step(p.y, 0.215) * step(0.3, p.z) * (1.0 - stache * step(0.5, uBeard) * step(uBeard, 2.5) - stache * step(3.5, uBeard));
          col = mix(col, uSkin * vec3(0.86, 0.66, 0.64), lips * 0.55);
          col *= 1.0 - 0.6 * step(ax, 0.07) * smoothstep(0.007, 0.0, abs(p.y - 0.185)) * step(0.33, p.z);
          // Eye black on the cheekbones.
          float eb = uEyeBlack * step(0.07, ax) * step(ax, 0.2) * smoothstep(0.025, 0.0, abs(p.y - 0.335)) * step(0.24, p.z);
          col = mix(col, vec3(0.03), eb);
          diffuseColor.rgb = col;
        }`,
      )
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.9, hairAmt);');
  };
  m.customProgramCacheKey = () => 'head';
  return m;
}

const cache = new Map<string, BodyData>();

/** The body for a build (cached: every player with the same build shares the geometry). */
export function bodyFor(key: string, joints: BindJoints, bw: number, lw: number, step = 0.04): BodyData {
  const hit = cache.get(key);
  if (hit) return hit;
  const P = buildPrims(joints, bw, lw);
  const f = (x: number, y: number, z: number) => evalPrims(P, x, y, z);

  // Grid over the body's bounds.
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  for (const p of P) {
    min.min(p.min);
    max.max(p.max);
  }
  const { pos, tris } = polygonize(f, min, max, step);

  // Smooth normals from the field's gradient; skin weights from the nearest primitives.
  const n = pos.length / 3;
  const normals = new Float32Array(n * 3);
  const skinIndex = new Uint16Array(n * 4);
  const skinWeight = new Float32Array(n * 4);
  const limbS = new Float32Array(n * 2);
  const e = 0.01;
  const p = new THREE.Vector3();
  const boneD = new Float32Array(BONE_NAMES.length);
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    const gx = f(x + e, y, z) - f(x - e, y, z);
    const gy = f(x, y + e, z) - f(x, y - e, z);
    const gz = f(x, y, z + e) - f(x, y, z - e);
    const gl = Math.hypot(gx, gy, gz) || 1;
    normals[i * 3] = gx / gl;
    normals[i * 3 + 1] = gy / gl;
    normals[i * 3 + 2] = gz / gl;

    boneD.fill(1e9);
    for (const pr of P) boneD[pr.bone] = Math.min(boneD[pr.bone], pr.f(x, y, z));
    const order = Array.from(boneD.keys()).sort((a, b) => boneD[a] - boneD[b]);
    const dmin = boneD[order[0]];
    let sum = 0;
    const w: number[] = [];
    for (let k = 0; k < 4; k++) {
      const wk = Math.exp(-(boneD[order[k]] - dmin) / 0.045);
      w.push(wk < 0.02 ? 0 : wk);
      sum += w[k];
    }
    for (let k = 0; k < 4; k++) {
      skinIndex[i * 4 + k] = order[k];
      skinWeight[i * 4 + k] = w[k] / sum;
    }
    p.set(x, y, z);
    // Distance down the arm (from the shoulder) or the leg (from the hip); -1 elsewhere.
    const along = (a: THREE.Vector3, b: THREE.Vector3) => {
      const ab = b.clone().sub(a);
      const L = ab.length();
      return Math.max(0, Math.min(L, p.clone().sub(a).dot(ab) / L));
    };
    const top = order[0];
    const sideOf = (r: number, l: number) => (top === r ? 'R' : top === l ? 'L' : null);
    const ua = sideOf(B.upperR, B.upperL);
    const fa = sideOf(B.foreR, B.foreL);
    const th = sideOf(B.thighR, B.thighL);
    const sh = sideOf(B.shinR, B.shinL);
    limbS[i * 2] = ua ? along(joints.shoulder[ua], joints.elbow[ua]) : fa ? joints.shoulder[fa].distanceTo(joints.elbow[fa]) + along(joints.elbow[fa], joints.wrist[fa]) : -1;
    limbS[i * 2 + 1] = th ? along(joints.hip[th], joints.knee[th]) : sh ? joints.hip[sh].distanceTo(joints.knee[sh]) + along(joints.knee[sh], joints.ankle[sh]) : -1;
  }

  // Orient triangles outward.
  const index: number[] = [];
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  for (let t = 0; t < tris.length; t += 3) {
    let [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    if (a === b || b === c || a === c) continue;
    va.fromArray(pos, a * 3);
    vb.fromArray(pos, b * 3);
    vc.fromArray(pos, c * 3);
    const fn = vb.sub(va).cross(vc.sub(va));
    const nsx = normals[a * 3] + normals[b * 3] + normals[c * 3];
    const nsy = normals[a * 3 + 1] + normals[b * 3 + 1] + normals[c * 3 + 1];
    const nsz = normals[a * 3 + 2] + normals[b * 3 + 2] + normals[c * 3 + 2];
    if (fn.x * nsx + fn.y * nsy + fn.z * nsz < 0) [b, c] = [c, b];
    index.push(a, b, c);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('limbS', new THREE.BufferAttribute(limbS, 2));
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
  geo.setIndex(index);
  geo.computeBoundingSphere();
  const data = { geometry: geo };
  cache.set(key, data);
  return data;
}

/**
 * Cloth for the body: team colour with procedural pinstripes and (for the jersey) a
 * button placket with piping. Drawn from the body's rest-pose position, so it needs no UVs
 * and moves with the cloth. `local` = stripes run around the mesh's own Y axis (sleeves).
 */
export function clothShader(m: THREE.MeshPhysicalMaterial, opts: { stripes: boolean; stripeColor: string; placket: boolean; local?: boolean; chestY?: number }): void {
  const uniforms = {
    uStripeColor: { value: new THREE.Color(opts.stripeColor) },
    uStripes: { value: opts.stripes ? 1 : 0 },
    uPlacket: { value: opts.placket ? 1 : 0 },
    uLocal: { value: opts.local ? 1 : 0 },
    uChestY: { value: opts.chestY ?? 3.35 },
  };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vBody;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBody = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vBody;\nuniform vec3 uStripeColor;\nuniform float uStripes;\nuniform float uPlacket;\nuniform float uLocal;\nuniform float uChestY;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          vec3 p = vBody;
          bool body = uLocal > 0.5 || p.y > uChestY - 0.4;
          vec2 c = (uLocal > 0.5 || body) ? vec2(0.0) : vec2(sign(p.x) * 0.34, 0.0);
          float R = body ? 0.62 : 0.26;
          float s = atan(p.x - c.x, p.z - c.y) * R / 0.11;
          float w = fwidth(s);
          float d0 = abs(fract(s + 0.5) - 0.5);
          float line = 1.0 - smoothstep(0.07 - w, 0.07 + w, d0);
          float far = clamp(w * 2.5 - 0.5, 0.0, 1.0);
          float stripe = mix(line, 0.14, far) * uStripes;
          diffuseColor.rgb = mix(diffuseColor.rgb, uStripeColor, stripe * 0.8);
          if (uPlacket > 0.5 && p.z > 0.0 && p.y > uChestY + 0.1 && p.y < uChestY + 1.78) {
            float ax = abs(p.x);
            if (ax < 0.055) diffuseColor.rgb *= 0.95;
            if (ax > 0.045 && ax < 0.058) diffuseColor.rgb = mix(diffuseColor.rgb, uStripeColor, 0.9);
            for (int i = 0; i < 6; i++) {
              float by = uChestY + 0.25 + float(i) * 0.27;
              if (length(vec2(p.x, p.y - by)) < 0.026) diffuseColor.rgb = vec3(0.93, 0.92, 0.88);
            }
          }
          // Soft folds where the cloth bunches (waist, behind the knee, the elbow crease).
          float fold = 0.5 + 0.5 * sin(p.y * 38.0 + sin(p.x * 9.0) * 2.0);
          diffuseColor.rgb *= 1.0 - 0.035 * fold;
        }`,
      );
  };
  m.customProgramCacheKey = () => `cloth|${opts.local ? 1 : 0}`;
}

export interface BodyLook {
  jersey: string;
  pants: string;
  /** Socks and the undershirt sleeves. */
  accent: string;
  skin: string;
  stripes: boolean;
}

/**
 * The whole body in one material: jersey, pants, stirrup socks, undershirt sleeves and
 * bare skin, chosen per pixel from where it is on the body (so hems are clean lines),
 * with pinstripes, a button placket and soft folds on the cloth.
 */
export function bodyMaterial(look: BodyLook, j: BindJoints): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.84, sheen: 0.45, sheenRoughness: 0.75, sheenColor: new THREE.Color('#ffffff') });
  const upperLen = j.shoulder.R.distanceTo(j.elbow.R);
  const thighLen = j.hip.R.distanceTo(j.knee.R);
  const uniforms = {
    uJersey: { value: new THREE.Color(look.jersey) },
    uPants: { value: new THREE.Color(look.pants) },
    uAccent: { value: new THREE.Color(look.accent) },
    uSkin: { value: new THREE.Color(look.skin) },
    uStripes: { value: look.stripes ? 1 : 0 },
    uChestY: { value: j.chest.y },
    uPelvisY: { value: j.pelvis.y },
    uSleeveEnd: { value: upperLen + 0.35 },
    uSockStart: { value: thighLen + 0.6 },
  };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 limbS;\nvarying vec3 vBody;\nvarying vec2 vLimb;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBody = position;\nvLimb = limbS;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vBody;
        varying vec2 vLimb;
        uniform vec3 uJersey, uPants, uAccent, uSkin;
        uniform float uStripes, uChestY, uPelvisY, uSleeveEnd, uSockStart;
        // Pinstripe coverage (0..1), stripes spaced round a vertical axis through c; where
        // they'd be finer than a pixel they fade to an even tint.
        float pinstripe(vec3 p, vec2 c, float R) {
          float s = atan(p.x - c.x, p.z - c.y) * R / 0.11;
          float w = fwidth(s);
          float d0 = abs(fract(s + 0.5) - 0.5);
          float line = 1.0 - smoothstep(0.07 - w, 0.07 + w, d0);
          return mix(line, 0.14, clamp(w * 2.5 - 0.5, 0.0, 1.0));
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float skinAmt = 0.0;
        {
          vec3 p = vBody;
          // 0 jersey, 1 pants, 2 accent (socks, undershirt), 3 skin.
          float region;
          bool onLeg = false;
          if (vLimb.x >= 0.0) {
            // Jersey sleeve (covered by the sleeve tube), undershirt to the forearm, then skin.
            region = vLimb.x < 0.5 ? 0.0 : (vLimb.x < uSleeveEnd ? 2.0 : 3.0);
          } else if (vLimb.y >= 0.0) {
            region = vLimb.y < uSockStart ? 1.0 : 2.0;
            onLeg = true;
          } else {
            region = (p.y > uChestY + 1.82 && length(p.xz) < 0.24) ? 3.0 : (p.y < uPelvisY + 0.3 ? 1.0 : 0.0);
          }
          vec3 col = region < 0.5 ? uJersey : region < 1.5 ? uPants : region < 2.5 ? uAccent : uSkin;
          skinAmt = region > 2.5 ? 1.0 : 0.0;
          if (region < 1.5) {
            // Pinstripes round the body, and round each leg below the hips: the two cross-fade
            // (at matching spacing) so no seam runs across the thighs.
            float stripe = pinstripe(p, vec2(0.0), 0.62);
            if (onLeg) {
              float legStripe = pinstripe(p, vec2(sign(p.x) * 0.34, 0.0), 0.33);
              stripe = mix(legStripe, stripe, smoothstep(uPelvisY - 0.45, uPelvisY - 0.05, p.y));
            }
            col = mix(col, uAccent, stripe * uStripes * 0.8);
            if (region < 0.5 && p.z > 0.0 && p.y > uChestY + 0.1 && p.y < uChestY + 1.78) {
              // Button placket with piping down the front.
              float ax = abs(p.x);
              if (ax < 0.055) col *= 0.95;
              if (ax > 0.045 && ax < 0.058) col = mix(col, uAccent, 0.9);
              for (int i = 0; i < 6; i++) {
                float by = uChestY + 0.25 + float(i) * 0.27;
                if (length(vec2(p.x, p.y - by)) < 0.026) col = vec3(0.93, 0.92, 0.88);
              }
            }
            // Soft folds in the cloth.
            float fold = 0.5 + 0.5 * sin(p.y * 31.0 + sin(p.x * 7.0 + p.z * 5.0) * 2.4);
            col *= 1.0 - 0.05 * fold;
          }
          diffuseColor.rgb = col;
        }`,
      )
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.55, skinAmt);');
  };
  m.customProgramCacheKey = () => 'body';
  return m;
}
