// Draws the island from the map: procedural geometry, merged or instanced to keep draw calls low.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CURB_WIDTH, FINISH_S, LANDMARKS, OUTER_HALF, ROAD_HALF, SKIRT_DEPTH, TREE_EXCLUSION, TREE_HEIGHT, TREE_MIN_GROUND, ZONES, zoneAt, type TrailMap, type Tree, type ZoneId } from '../trail/map.ts';
import { seeded, TRAIL_LENGTH } from '../trail/math.ts';
import { buildTunnel, INNER } from '../trail/tunnel.ts';
import type { BoatName, DressingName, Part, SceneryAssets } from './sceneryAssets.ts';

export interface Scenery {
  group: THREE.Group;
  update(dt: number): void;
}

const lambert = (options: THREE.MeshLambertMaterialParameters = {}) => new THREE.MeshLambertMaterial(options);

function paint(geometry: THREE.BufferGeometry, color: THREE.ColorRepresentation): THREE.BufferGeometry {
  const c = new THREE.Color(color);
  const count = geometry.getAttribute('position').count;
  const values = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) c.toArray(values, i * 3);
  geometry.setAttribute('color', new THREE.BufferAttribute(values, 3));
  return geometry;
}

function merged(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const result = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return result;
}

/** A square-section bar from one point to another. */
function beam(a: THREE.Vector3, b: THREE.Vector3, size: number, color: THREE.ColorRepresentation): THREE.BufferGeometry {
  const direction = b.clone().sub(a);
  const geometry = new THREE.BoxGeometry(size, size, direction.length());
  geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), direction.normalize()));
  const middle = a.clone().add(b).multiplyScalar(0.5);
  return paint(geometry.translate(middle.x, middle.y, middle.z), color);
}

function canvasTexture(width: number, height: number, draw: (g: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext('2d')!);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Sweeps a cross-section of (lane, height) points along the lap, with UVs in metres. */
function ribbon(map: TrailMap, strips: Array<{ profile: Array<[number, number]>; color: (s: number) => string }>) {
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const color = new THREE.Color();
  const rings = map.lut.length;
  const frames = Array.from({ length: rings + 1 }, (_, i) => map.frameAt((i % rings) * map.spacing));
  for (const strip of strips) {
    for (let r = 0; r < rings; r += 1) {
      color.set(strip.color(r * map.spacing));
      for (let i = 0; i + 1 < strip.profile.length; i += 1) {
        const corners = [[r, i], [r, i + 1], [r + 1, i + 1], [r, i], [r + 1, i + 1], [r + 1, i]] as const;
        for (const [ring, k] of corners) {
          const [lane, height] = strip.profile[k]!;
          const { pos, right } = frames[ring]!;
          positions.push(pos.x + right.x * lane, pos.y + height, pos.z + right.z * lane);
          uvs.push(lane + ROAD_HALF, ring * map.spacing);
          colors.push(color.r, color.g, color.b);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function buildRoad(map: TrailMap): THREE.Object3D[] {
  const texture = canvasTexture(256, 256, (g) => {
    g.fillStyle = '#b98d5b';
    g.fillRect(0, 0, 256, 256);
    const random = seeded(5);
    for (let i = 0; i < 900; i += 1) {
      g.fillStyle = random() < 0.5 ? '#ad8254' : '#c69b69';
      g.fillRect(random() * 253, random() * 253, 3, 3);
    }
    g.fillStyle = '#f1e4c2';
    g.fillRect(5, 0, 5, 256);
    g.fillRect(246, 0, 5, 256);
    g.fillRect(126, 40, 4, 110);
  });
  // One tile is 6 m by 6 m.
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / (ROAD_HALF * 2), 1 / (ROAD_HALF * 2));
  const surface = ribbon(map, [{ profile: [[-ROAD_HALF, 0], [ROAD_HALF, 0]], color: () => '#ffffff' }]);
  const edge = OUTER_HALF;
  const inner = edge - CURB_WIDTH;
  const stripes = (s: number) => (Math.floor(s / 2) % 2 ? '#f2eee2' : '#c9503e');
  const skirt = () => '#7a6a58';
  const sides = ribbon(map, [
    { profile: [[-edge, 0.08], [-inner, 0.08], [-inner, 0]], color: stripes },
    { profile: [[inner, 0], [inner, 0.08], [edge, 0.08]], color: stripes },
    { profile: [[-edge, -SKIRT_DEPTH], [-edge, 0.08]], color: skirt },
    { profile: [[edge, 0.08], [edge, -SKIRT_DEPTH]], color: skirt },
  ]);
  return [
    new THREE.Mesh(surface, lambert({ map: texture })),
    new THREE.Mesh(sides, lambert({ vertexColors: true, side: THREE.DoubleSide })),
  ];
}

function buildTerrain(map: TrailMap): THREE.Mesh {
  const { terrain } = map;
  const { cols, rows, cell, heights } = terrain;
  const positions = new Float32Array(cols * rows * 3);
  for (let r = 0; r < rows; r += 1)
    for (let c = 0; c < cols; c += 1)
      positions.set([terrain.minX + c * cell, heights[r * cols + c]!, terrain.minZ + r * cell], (r * cols + c) * 3);
  const indices: number[] = [];
  for (let r = 0; r + 1 < rows; r += 1)
    for (let c = 0; c + 1 < cols; c += 1) {
      const a = r * cols + c;
      indices.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1);
    }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const normals = geometry.getAttribute('normal');
  const colors = new Float32Array(cols * rows * 3);
  const random = seeded(11);
  const color = new THREE.Color();
  for (let i = 0; i < cols * rows; i += 1) {
    const y = heights[i]!;
    color.set(y < 1.2 ? '#e2cf98' : normals.getY(i) < 0.82 ? '#9a8f70' : y > 14 ? '#76a257' : '#86b862');
    color.offsetHSL(0, 0, (random() - 0.5) * 0.045).toArray(colors, i * 3);
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return new THREE.Mesh(geometry, lambert({ vertexColors: true }));
}

function buildTunnelMeshes(map: TrailMap): THREE.Object3D[] {
  const { inner, rock } = buildTunnel(map);
  const zone = ZONES.find((z) => z.id === 'tunnel')!;
  const spacing = 8;
  // Pools of light are baked into the lining: no real lamps to pay for.
  const position = inner.getAttribute('position');
  const colors = new Float32Array(position.count * 3);
  const perRing = (INNER.length - 1) * 6;
  const dark = new THREE.Color('#3d3a38');
  const lit = new THREE.Color('#c79c63');
  const color = new THREE.Color();
  for (let i = 0; i < position.count; i += 1) {
    const ring = Math.floor(i / perRing) + ([2, 4, 5].includes(i % 6) ? 1 : 0);
    const off = Math.abs((ring % spacing) - spacing / 2) / (spacing / 2);
    color.lerpColors(dark, lit, off ** 2).toArray(colors, i * 3);
  }
  inner.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const lamps: THREE.BufferGeometry[] = [];
  const point = new THREE.Vector3();
  for (let s = zone.from; s <= zone.to; s += spacing) {
    const heading = map.frameAt(s).tangent;
    for (const side of [-1, 1]) {
      map.place(s, side * 3.95, point);
      lamps.push(new THREE.BoxGeometry(0.16, 0.22, 1.3).rotateY(Math.atan2(heading.x, heading.z)).translate(point.x, point.y + 4.1, point.z));
    }
  }
  return [
    new THREE.Mesh(inner, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, fog: false })),
    new THREE.Mesh(rock, lambert({ color: '#7d8262', side: THREE.DoubleSide, flatShading: true })),
    new THREE.Mesh(merged(lamps), new THREE.MeshBasicMaterial({ color: '#fff0b8' })),
  ];
}

function bridgeParts(map: TrailMap): THREE.BufferGeometry[] {
  const red = '#c4402f';
  const zone = ZONES.find((z) => z.id === 'bridge')!;
  const parts: THREE.BufferGeometry[] = [];
  const at = (s: number, lane: number, height: number) => {
    const p = map.place(s, lane);
    p.y += height;
    return p;
  };
  const towers = [235, 325];
  /** Height of the main cable over the deck. */
  const cable = (s: number) => {
    if (s < towers[0]!) return 0.5 + 19.5 * ((s - zone.from) / (towers[0]! - zone.from)) ** 1.6;
    if (s > towers[1]!) return 0.5 + 19.5 * ((zone.to - s) / (zone.to - towers[1]!)) ** 1.6;
    return 3 + 17 * (((s - 280) / 45) ** 2);
  };
  for (const side of [-1, 1]) {
    for (let s = zone.from; s < zone.to; s += 4) {
      parts.push(beam(at(s, side * 3.55, 0), at(s, side * 3.55, 1.15), 0.12, red));
      parts.push(beam(at(s, side * 3.55, 1.15), at(s + 4, side * 3.55, 1.15), 0.14, red));
      parts.push(beam(at(s, side * 3.6, -0.7), at(s + 4, side * 3.6, -0.7), 0.55, red));
      parts.push(beam(at(s, side * 4.5, cable(s)), at(s + 4, side * 4.5, cable(s + 4)), 0.2, red));
      parts.push(beam(at(s, side * 4.5, -0.4), at(s, side * 4.5, cable(s)), 0.07, '#8f3329'));
    }
    for (const s of towers) {
      const foot = at(s, side * 4.6, 0);
      foot.y = -7;
      parts.push(beam(foot, at(s, side * 4.6, 20.5), 1.1, red));
    }
  }
  for (const s of towers) for (const height of [-2.2, 9, 19.5]) parts.push(beam(at(s, -4.6, height), at(s, 4.6, height), 0.9, red));
  for (const s of [zone.from + 8, zone.to - 8]) {
    const top = at(s, 0, -1.6);
    parts.push(beam(new THREE.Vector3(top.x, -7, top.z), top, 4.5, '#a79c8b'));
  }
  return parts;
}

function propParts(map: TrailMap): THREE.BufferGeometry[] {
  const parts: THREE.BufferGeometry[] = [];
  const at = (s: number, lane: number, height: number) => {
    const p = map.place(s, lane);
    p.y += height;
    return p;
  };
  // Plaza paving and the start / finish arch.
  for (let s = -40; s < 150; s += 3) {
    for (const side of [-1, 1]) {
      parts.push(beam(at(s, side * 5.2, -0.45), at(s + 3.05, side * 5.2, -0.45), 0.6, s % 2 ? '#d8cdb6' : '#cfc2a8'));
    }
  }
  for (const side of [-1, 1]) parts.push(beam(at(FINISH_S, side * 4, -0.4), at(FINISH_S, side * 4, 5.4), 0.45, '#1b4939'));
  parts.push(beam(at(FINISH_S, -4.2, 5.5), at(FINISH_S, 4.2, 5.5), 0.35, '#d6ee79'));
  const awnings = ['#e66948', '#48bcb4', '#e9c24d', '#a38adb'];
  for (let i = 0; i < 8; i += 1) {
    const s = 25 + i * 18;
    const side = i % 2 ? 1 : -1;
    parts.push(beam(at(s, side * 6.4, -0.2), at(s + 2.4, side * 6.4, -0.2), 1.5, '#efe7d3'));
    parts.push(beam(at(s - 0.2, side * 6.4, 2.3), at(s + 2.6, side * 6.4, 2.3), 0.5, awnings[i % 4]!));
    for (const along of [s, s + 2.4]) parts.push(beam(at(along, side * 6.4, 0.5), at(along, side * 6.4, 2.2), 0.14, '#6b5a48'));
  }
  // Tunnel floor between the curbs and the lining, where grass would otherwise show.
  for (let s = 680; s < 820; s += 3) {
    for (const side of [-1, 1]) parts.push(beam(at(s, side * 3.8, -0.5), at(s + 3.05, side * 3.8, -0.5), 0.9, '#57524c'));
  }
  // Lookout fence.
  for (let s = 900; s < 1030; s += 3) {
    for (const side of [-1, 1]) {
      parts.push(beam(at(s, side * 5, -0.4), at(s, side * 5, 0.9), 0.16, '#8a6845'));
      parts.push(beam(at(s, side * 5, 0.85), at(s + 3, side * 5, 0.85), 0.12, '#a47f56'));
    }
  }
  return parts;
}

function buildSigns(map: TrailMap): { board: THREE.Mesh; posts: THREE.BufferGeometry[] } {
  const labels = [...Array.from({ length: 12 }, (_, i) => `${(i + 1) * 100} m`), 'LARGADA · CHEGADA'];
  const texture = canvasTexture(1024, 512, (g) => {
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    labels.forEach((label, i) => {
      const x = (i % 4) * 256;
      const y = Math.floor(i / 4) * 128;
      g.fillStyle = '#f9fbf5';
      g.fillRect(x, y, 256, 128);
      g.fillStyle = '#1b4939';
      g.fillRect(x + 7, y + 7, 242, 114);
      g.fillStyle = '#f9fbf5';
      g.font = `800 ${i < 12 ? 62 : 22}px system-ui, sans-serif`;
      g.fillText(label, x + 128, y + 68);
    });
  });
  const boards: THREE.BufferGeometry[] = [];
  const posts: THREE.BufferGeometry[] = [];
  labels.forEach((_, i) => {
    const finish = i === 12;
    // The banner hangs just before the arch, on the side the finisher comes from.
    const s = finish ? FINISH_S - 0.3 : (i + 1) * 100;
    const frame = map.frameAt(s);
    // Inside the tunnel the sign has to clear the wall.
    const lane = finish ? 0 : zoneAt(s).id === 'tunnel' ? 3.6 : 4.3;
    const [width, height, lift] = finish ? [6.4, 1.1, 5.5] : [1.15, 0.6, 2.1];
    const geometry = new THREE.PlaneGeometry(width, height);
    const uv = geometry.getAttribute('uv');
    for (let k = 0; k < uv.count; k += 1)
      uv.setXY(k, ((i % 4) + uv.getX(k)) / 4, 1 - (Math.floor(i / 4) + 1 - uv.getY(k)) / 4);
    const p = map.place(s, lane);
    geometry.rotateY(Math.atan2(-frame.tangent.x, -frame.tangent.z)).translate(p.x, p.y + lift, p.z);
    boards.push(geometry);
    if (!finish) posts.push(beam(new THREE.Vector3(p.x, p.y - 0.5, p.z), new THREE.Vector3(p.x, p.y + 1.8, p.z), 0.1, '#6b5a48'));
  });
  return { board: new THREE.Mesh(merged(boards), new THREE.MeshBasicMaterial({ map: texture })), posts };
}

function buildTurbines(map: TrailMap, { body, blades, hub }: SceneryAssets['windmill']): { meshes: THREE.Object3D[]; update(dt: number): void } {
  const spots = [845, 895, 945, 1010, 1065].map((s, i) => {
    const p = map.place(s, (i % 2 ? -1 : 1) * (24 + (i % 3) * 7));
    p.y = Math.max(0, map.terrain.heightAt(p.x, p.z)) - 0.3;
    const heading = map.frameAt(s).tangent;
    // The model faces -x, so a quarter turn more points the blades back down the road.
    return { p, yaw: Math.atan2(-heading.x, -heading.z) + Math.PI / 2 };
  });
  const scale = 15;
  const towers = new THREE.InstancedMesh(body.geometry, lambert({ map: body.map }), spots.length);
  const rotors = new THREE.InstancedMesh(blades.geometry, lambert({ map: blades.map }), spots.length);
  const object = new THREE.Object3D();
  const rotor = new THREE.Object3D();
  const matrix = new THREE.Matrix4();
  const place = ({ p, yaw }: (typeof spots)[number]) => {
    object.position.copy(p);
    object.rotation.y = yaw;
    object.scale.setScalar(scale);
    object.updateMatrix();
  };
  let angle = 0;
  const update = (dt: number) => {
    angle += dt * 1.3;
    spots.forEach((spot, i) => {
      place(spot);
      rotor.position.copy(hub);
      rotor.rotation.x = angle + i * 1.1;
      rotor.updateMatrix();
      rotors.setMatrixAt(i, matrix.multiplyMatrices(object.matrix, rotor.matrix));
    });
    rotors.instanceMatrix.needsUpdate = true;
  };
  spots.forEach((spot, i) => {
    place(spot);
    towers.setMatrixAt(i, object.matrix);
  });
  update(0);
  towers.computeBoundingSphere();
  rotors.computeBoundingSphere();
  return { meshes: [towers, rotors], update };
}

export interface Placement<Name extends string = string> {
  name: Name;
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
  /** No part of the model reaches further than this from (x, z). */
  radius: number;
}

/** Nothing of the start and finish dressing comes closer than this to the middle of any stretch of road. */
export const DRESSING_CLEARANCE = 4.8;

/** Scale, and half the footprint's diagonal at that scale. */
const DRESSING: Record<DressingName, readonly [scale: number, radius: number]> = {
  grandStandCovered: [5, 3.6],
  tent: [3.6, 2.6],
  tentClosed: [3.6, 2.6],
  flagCheckers: [4.5, 0.45],
  flagRed: [3.6, 0.36],
  barrierRed: [3.2, 0.45],
};

/** Metres along the lap and lane of everything wanted around the line; negative is just before it. */
const WANTED: ReadonlyArray<readonly [DressingName, number, number]> = [
  ...[-1, 1].flatMap((side) => [
    ['flagCheckers', -2, side * 5.6],
    ['flagCheckers', 2, side * 5.6],
    ...[-14, -11, -8, -5, 6, 9, 12, 15].map((s) => ['barrierRed', s, side * 5.35] as const),
    ...[19, 43, 67, 91, 115, 139].map((s) => ['flagRed', s, side * 5.7] as const),
  ] as Array<readonly [DressingName, number, number]>),
  // The stands and most tents go inland of the stalls on the left, where the ground is level.
  ['grandStandCovered', 16, -11.5],
  ['grandStandCovered', 26, -11.5],
  ['grandStandCovered', 36, -11.5],
  ['tent', -21, -10.5],
  ['tent', 44, -10.5],
  ['tentClosed', 76, -10.5],
  ['tent', 114, -10.5],
  ['tentClosed', 70, 9.8],
  ['tent', 96, 9.8],
];

/** The lowest and highest ground within a circle. */
function relief(map: TrailMap, x: number, z: number, radius: number): [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (let dx = -radius; dx <= radius + 1e-6; dx += radius / 3)
    for (let dz = -radius; dz <= radius + 1e-6; dz += radius / 3) {
      const y = map.terrain.heightAt(x + dx, z + dz);
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
  return [low, high];
}

function roadDistance(map: TrailMap, x: number, z: number): number {
  let nearest = Infinity;
  map.near(x, z, 24, (_, d) => (nearest = Math.min(nearest, d)));
  return nearest;
}

/**
 * Puts each piece where it was wanted or, if the ground or the road is in the way there, a little
 * further along or out. A piece that fits nowhere nearby is left out.
 */
export function placeDressing(map: TrailMap): Placement<DressingName>[] {
  const placed: Placement<DressingName>[] = [];
  for (const [name, wantedS, wantedLane] of WANTED) {
    const [scale, radius] = DRESSING[name];
    const small = radius < 1;
    const side = Math.sign(wantedLane);
    search: for (const out of small ? [0] : [0, 1, 2, 3, 4]) {
      for (const along of [0, 2, -2, 4, -4, 6, -6]) {
        const s = wantedS + along;
        const p = map.place(s, wantedLane + side * out);
        const [low, high] = relief(map, p.x, p.z, radius);
        // Barriers stand on the paving; the rest stands on the grass.
        const road = map.frameAt(s).pos.y;
        const paved = name === 'barrierRed';
        const y = paved ? road - 0.15 : low - 0.02;
        if (!paved && (high - low > (small ? 0.4 : 0.6) || low < TREE_MIN_GROUND || Math.abs(low - road) > 2)) continue;
        if (roadDistance(map, p.x, p.z) - radius < DRESSING_CLEARANCE) continue;
        if (placed.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < q.radius + radius)) continue;
        const { right } = map.frameAt(s);
        // The front of a model is -z: turned towards the road.
        placed.push({ name, x: p.x, y, z: p.z, yaw: Math.atan2(side * right.x, side * right.z), scale, radius });
        break search;
      }
    }
  }
  return placed;
}

/** Boats and buoys: scale, and how far from its origin the model reaches at that scale. */
const BOATS: Record<BoatName, readonly [scale: number, radius: number]> = {
  'boat-sail-a': [2.2, 5],
  'boat-sail-b': [2.2, 5.1],
  'boat-fishing-small': [2, 4.3],
  buoy: [1.4, 1],
  'buoy-flag': [1.4, 1.5],
};
/** Terrain under a floating model stays at least this far below the surface (y = 0). */
export const DRAUGHT = 1;

/** Craft in the strait under the red bridge and off the coast road, only where the water is open. */
export function placeBoats(map: TrailMap): Placement<BoatName>[] {
  const random = seeded(77);
  const placed: Placement<BoatName>[] = [];
  const names = Object.keys(BOATS) as BoatName[];
  const waters = [
    { from: 215, to: 345, near: 12, far: 45, count: 8 },
    { from: 1100, to: TRAIL_LENGTH, near: 55, far: 115, count: 16 },
  ];
  for (const { from, to, near, far, count } of waters) {
    for (let found = 0, tries = 0; found < count && tries < count * 300; tries += 1) {
      const name = names[found % names.length]!;
      const [scale, radius] = BOATS[name];
      const p = map.place(from + random() * (to - from), (random() < 0.5 ? -1 : 1) * (near + random() * (far - near)));
      const yaw = random() * Math.PI * 2;
      if (relief(map, p.x, p.z, radius)[1] > -DRAUGHT || roadDistance(map, p.x, p.z) < radius + 8) continue;
      if (placed.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < q.radius + radius + 3)) continue;
      // Hulls sit a little into the water; the buoys are modelled with their waterline at zero.
      placed.push({ name, x: p.x, y: name.startsWith('buoy') ? 0 : -0.25 * scale, z: p.z, yaw, scale, radius });
      found += 1;
    }
  }
  return placed;
}

/** Bushes and rocks between the trees, under the same rules the forest is planted by. */
export function scatterUndergrowth(map: TrailMap, kind: 'bush' | 'rock'): Tree[] {
  const random = seeded(kind === 'bush' ? 31 : 47);
  const wanted: Record<ZoneId, number> = kind === 'bush'
    ? { village: 20, bridge: 8, forest: 160, tunnel: 15, cliffs: 40, coast: 40 }
    : { village: 4, bridge: 10, forest: 35, tunnel: 15, cliffs: 40, coast: 35 };
  const blockers = [...placeDressing(map), ...placeLandmarks(map)];
  const found: Tree[] = [];
  for (const zone of ZONES) {
    for (let count = 0, tries = 0; count < wanted[zone.id] && tries < wanted[zone.id] * 20; tries += 1) {
      const s = zone.from + random() * (zone.to - zone.from);
      const side = random() < 0.5 ? -1 : 1;
      const near = zone.id === 'tunnel' ? 17 : TREE_EXCLUSION + 0.4;
      const p = map.place(s, side * (near + random() ** 2 * 22));
      const y = map.terrain.heightAt(p.x, p.z);
      const scale = (kind === 'bush' ? 0.9 : 0.8) + random() * 1.3;
      const yaw = random() * Math.PI * 2;
      const tint = random();
      if (y < TREE_MIN_GROUND || blockers.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < q.radius + scale)) continue;
      let blocked = false;
      map.near(p.x, p.z, 17, (sample, d) => {
        if (d < TREE_EXCLUSION || (sample.zone === 'tunnel' && d < 16)) blocked = true;
      });
      if (blocked) continue;
      found.push({ x: p.x, y, z: p.z, scale, yaw, tint });
      count += 1;
    }
  }
  return found;
}

/** The map's forest, minus the trees that would grow through the start/finish dressing or landmarks. */
export function standingTrees(map: TrailMap): Tree[] {
  const blockers = [...placeDressing(map), ...placeLandmarks(map)];
  return map.trees.filter((t) => !blockers.some((q) => Math.hypot(q.x - t.x, q.z - t.z) < q.radius + 1.2));
}

/** One instanced draw per model, all sharing a material; `tint` varies the shade. */
function instanced(models: THREE.BufferGeometry[], spots: Tree[], height: number): THREE.InstancedMesh[] {
  const material = lambert({ vertexColors: true });
  const object = new THREE.Object3D();
  const color = new THREE.Color();
  return models.map((geometry, variant) => {
    const mine = spots.filter((spot) => Math.floor(((spot.tint * 13) % 1) * models.length) === variant);
    const mesh = new THREE.InstancedMesh(geometry, material, mine.length);
    mine.forEach((spot, i) => {
      object.position.set(spot.x, spot.y - 0.05, spot.z);
      object.rotation.y = spot.yaw;
      object.scale.setScalar(spot.scale * height);
      object.updateMatrix();
      mesh.setMatrixAt(i, object.matrix);
      mesh.setColorAt(i, color.setScalar(0.82 + ((spot.tint * 7) % 1) * 0.28));
    });
    mesh.computeBoundingSphere();
    return mesh;
  });
}

/** Models that never move, merged into one draw per texture (and one for all the flat colours). */
function still<Name extends string>(models: Record<Name, Part[]>, placements: Placement<Name>[]): THREE.Mesh[] {
  const groups = new Map<string, { map: THREE.Texture | null; parts: THREE.BufferGeometry[] }>();
  const object = new THREE.Object3D();
  for (const { name, x, y, z, yaw, scale } of placements) {
    object.position.set(x, y, z);
    object.rotation.y = yaw;
    object.scale.setScalar(scale);
    object.updateMatrix();
    for (const { geometry, map } of models[name]) {
      // Each model brings its own copy of a kit's texture; the file name tells them apart.
      const key = map ? map.name || map.uuid : '';
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { map, parts: [] }));
      group.parts.push(geometry.clone().applyMatrix4(object.matrix));
    }
  }
  return [...groups.values()].map(({ map, parts }) => new THREE.Mesh(merged(parts), lambert(map ? { map } : { vertexColors: true })));
}

export type LandmarkId = 'waterfall' | 'lighthouse' | 'pier';

export interface LandmarkPlacement {
  id: LandmarkId;
  x: number;
  y: number;
  z: number;
  yaw: number;
  radius: number;
  /** Seaward tip of the pier; omitted for point landmarks. */
  endX?: number;
  endZ?: number;
  /** Ground height at (x, z), or seabed height at the pier's seaward tip. */
  groundY: number;
  /** Top elevation of the landmark structure. */
  topY: number;
}

/** Computes deterministic placements for the three custom scenic landmarks. */
export function placeLandmarks(map: TrailMap): LandmarkPlacement[] {
  const byId = (id: LandmarkId) => LANDMARKS.find((l) => l.id === id)!;

  // 1. Waterfall: rocky cliff + cascade on the left slope at s = 525.
  const wf = byId('waterfall');
  const wfFrame = map.frameAt(wf.s);
  const wfPos = map.place(wf.s, wf.side);
  const wfGround = map.terrain.heightAt(wfPos.x, wfPos.z);
  const waterfall: LandmarkPlacement = {
    id: 'waterfall',
    x: wfPos.x,
    y: wfGround,
    z: wfPos.z,
    yaw: Math.atan2(wfFrame.right.x, wfFrame.right.z),
    radius: 7,
    groundY: wfGround,
    topY: wfGround + 15,
  };

  // 2. Lighthouse: red-and-white tower anchored into the rocky promontory at s = 1050.
  const lh = byId('lighthouse');
  const lhPos = map.place(lh.s, lh.side);
  const [lhLow] = relief(map, lhPos.x, lhPos.z, 4.5);
  const lhGround = map.terrain.heightAt(lhPos.x, lhPos.z);
  const lighthouse: LandmarkPlacement = {
    id: 'lighthouse',
    x: lhPos.x,
    y: lhLow - 0.5,
    z: lhPos.z,
    yaw: 0,
    radius: 4.5,
    groundY: lhGround,
    topY: lhGround + 21.2,
  };

  // 3. Pier: extends from the shoreline out over the sea along the seaward side of s = 1170.
  const pr = byId('pier');
  const prFrame = map.frameAt(pr.s);
  const dir = Math.sign(pr.side) || -1;
  let shoreLane = Math.abs(pr.side);
  while (shoreLane < 120) {
    const q = map.place(pr.s, dir * shoreLane);
    if (map.terrain.heightAt(q.x, q.z) <= 0) break;
    shoreLane += 1;
  }
  const startPos = map.place(pr.s, dir * Math.max(Math.abs(pr.side), shoreLane - 4));
  const endPos = map.place(pr.s, dir * (shoreLane + 26));
  const deckY = 1.6;
  const pier: LandmarkPlacement = {
    id: 'pier',
    x: startPos.x,
    y: deckY,
    z: startPos.z,
    endX: endPos.x,
    endZ: endPos.z,
    yaw: Math.atan2(dir * prFrame.right.x, dir * prFrame.right.z),
    radius: 3,
    groundY: map.terrain.heightAt(endPos.x, endPos.z),
    topY: deckY + 1.1,
  };

  return [waterfall, lighthouse, pier];
}

function landmarkParts(map: TrailMap): { solid: THREE.BufferGeometry[]; water: THREE.BufferGeometry[]; glow: THREE.BufferGeometry[] } {
  const solid: THREE.BufferGeometry[] = [];
  const water: THREE.BufferGeometry[] = [];
  const glow: THREE.BufferGeometry[] = [];

  for (const lm of placeLandmarks(map)) {
    if (lm.id === 'waterfall') {
      const fx = Math.sin(lm.yaw);
      const fz = Math.cos(lm.yaw);
      const rx = fz;
      const rz = -fx;
      const local = (along: number, across: number, up: number) =>
        new THREE.Vector3(lm.x + fx * along + rx * across, lm.y + up, lm.z + fz * along + rz * across);

      // Stepped cliff outcrop behind the cascade.
      const rocks: Array<[number, number, number, number, number, number, string]> = [
        [-3.2, 0, 6.5, 6.5, 16, 5, '#6f6a5d'],
        [-2.8, -3.6, 5, 4.2, 13, 4.4, '#7d7768'],
        [-2.8, 3.6, 5.5, 4.4, 14, 4.6, '#625e52'],
        [-1.8, -2.5, 1.5, 3.2, 5, 3.4, '#756f61'],
        [-1.8, 2.7, 1.8, 3.4, 5.5, 3.4, '#6a6558'],
      ];
      for (const [along, across, up, w, h, d, color] of rocks) {
        const p = local(along, across, up);
        solid.push(paint(new THREE.BoxGeometry(w, h, d).rotateY(lm.yaw).translate(p.x, p.y, p.z), color));
      }

      // Falling water curtain, crest foam, and plunge pool.
      const fallPos = local(-0.2, 0, 7.2);
      water.push(paint(new THREE.BoxGeometry(3.8, 13.8, 0.55).rotateY(lm.yaw).translate(fallPos.x, fallPos.y, fallPos.z), '#79d4e8'));
      const crest = local(-0.1, 0, 14.1);
      water.push(paint(new THREE.BoxGeometry(4.1, 0.7, 0.9).rotateY(lm.yaw).translate(crest.x, crest.y, crest.z), '#e6f8fc'));
      const pool = local(2.0, 0, 0.15);
      water.push(paint(new THREE.CylinderGeometry(4.8, 5.2, 0.4, 16).translate(pool.x, pool.y, pool.z), '#4db6ce'));
      const splash = local(0.3, 0, 0.42);
      water.push(paint(new THREE.CylinderGeometry(2.4, 2.8, 0.35, 12).translate(splash.x, splash.y, splash.z), '#e8f9fd'));
    } else if (lm.id === 'lighthouse') {
      const baseH = lm.groundY - lm.y + 2.6;
      solid.push(paint(new THREE.CylinderGeometry(4.0, 5.0, baseH, 10).translate(lm.x, lm.y + baseH / 2 - 1, lm.z), '#8d8677'));

      // 5 alternating red and white tapered bands.
      const towerStart = lm.groundY + 1.4;
      const bands = 5;
      const bandH = 3.0;
      for (let i = 0; i < bands; i += 1) {
        const rBottom = 3.1 - i * 0.28;
        const rTop = 3.1 - (i + 1) * 0.28;
        const color = i % 2 === 0 ? '#f4efe4' : '#c84232';
        solid.push(
          paint(
            new THREE.CylinderGeometry(rTop, rBottom, bandH, 12).translate(lm.x, towerStart + i * bandH + bandH / 2, lm.z),
            color,
          ),
        );
      }

      const galleryY = towerStart + bands * bandH;
      solid.push(paint(new THREE.CylinderGeometry(2.35, 2.1, 0.45, 12).translate(lm.x, galleryY + 0.22, lm.z), '#3b4045'));
      glow.push(new THREE.CylinderGeometry(1.35, 1.35, 2.1, 12).translate(lm.x, galleryY + 1.5, lm.z));
      solid.push(paint(new THREE.ConeGeometry(2.15, 2.3, 12).translate(lm.x, galleryY + 3.65, lm.z), '#c84232'));
    } else if (lm.id === 'pier' && lm.endX !== undefined && lm.endZ !== undefined) {
      const start = new THREE.Vector3(lm.x, lm.y, lm.z);
      const end = new THREE.Vector3(lm.endX, lm.y, lm.endZ);
      const span = end.clone().sub(start);
      const length = span.length();
      const dir = span.clone().normalize();
      const side = new THREE.Vector3(dir.z, 0, -dir.x);
      const halfW = 2.0;

      // Longitudinal stringers and transverse deck planks.
      for (const s of [-halfW + 0.25, 0, halfW - 0.25]) {
        const a = start.clone().addScaledVector(side, s).setY(lm.y - 0.18);
        const b = end.clone().addScaledVector(side, s).setY(lm.y - 0.18);
        solid.push(beam(a, b, 0.22, '#6d5239'));
      }
      for (let d = 0.4; d <= length; d += 0.9) {
        const center = start.clone().addScaledVector(dir, d);
        const width = d > length - 4.5 ? halfW * 2 + 2.2 : halfW * 2;
        const color = Math.floor(d) % 2 ? '#9c7954' : '#8e6d4a';
        solid.push(
          paint(new THREE.BoxGeometry(width, 0.14, 0.72).rotateY(lm.yaw).translate(center.x, lm.y, center.z), color),
        );
      }

      // Pilings reaching into the seabed and rising slightly above the deck as bollards.
      for (let d = 0; d <= length + 0.01; d += 5) {
        const clamped = Math.min(d, length);
        const w = clamped > length - 4.5 ? halfW + 0.9 : halfW - 0.15;
        for (const s of [-w, w]) {
          const p = start.clone().addScaledVector(dir, clamped).addScaledVector(side, s);
          const seabed = Math.min(map.terrain.heightAt(p.x, p.z) - 0.8, -0.8);
          solid.push(beam(new THREE.Vector3(p.x, seabed, p.z), new THREE.Vector3(p.x, lm.y + 0.85, p.z), 0.32, '#5c442f'));
        }
      }

      // Side handrails along the main walkway.
      const railEnd = start.clone().addScaledVector(dir, Math.max(0, length - 4.5));
      for (const s of [-halfW + 0.15, halfW - 0.15]) {
        solid.push(
          beam(
            start.clone().addScaledVector(side, s).setY(lm.y + 0.82),
            railEnd.clone().addScaledVector(side, s).setY(lm.y + 0.82),
            0.12,
            '#a5825a',
          ),
        );
      }
    }
  }

  return { solid, water, glow };
}

export function buildScenery(map: TrailMap, assets: SceneryAssets): Scenery {
  const group = new THREE.Group();
  const sea = new THREE.Mesh(new THREE.PlaneGeometry(3000, 3000).rotateX(-Math.PI / 2), lambert({ color: '#3f95b5' }));
  const signs = buildSigns(map);
  const landmarks = landmarkParts(map);
  const props = new THREE.Mesh(
    merged([...bridgeParts(map), ...propParts(map), ...signs.posts, ...landmarks.solid]),
    lambert({ vertexColors: true }),
  );
  const waterfallWater = new THREE.Mesh(merged(landmarks.water), lambert({ vertexColors: true, transparent: true, opacity: 0.88 }));
  const lighthouseGlow = new THREE.Mesh(merged(landmarks.glow), new THREE.MeshBasicMaterial({ color: '#fff3b0' }));
  const turbines = buildTurbines(map, assets.windmill);
  group.add(
    sea,
    buildTerrain(map),
    ...buildRoad(map),
    ...buildTunnelMeshes(map),
    props,
    waterfallWater,
    lighthouseGlow,
    signs.board,
    ...turbines.meshes,
    ...instanced(assets.trees, standingTrees(map), TREE_HEIGHT),
    ...instanced(assets.bushes, scatterUndergrowth(map, 'bush'), 1),
    ...instanced(assets.rocks, scatterUndergrowth(map, 'rock'), 1),
    ...still(assets.dressing, placeDressing(map)),
    ...still(assets.boats, placeBoats(map)),
  );
  return { group, update: turbines.update };
}
