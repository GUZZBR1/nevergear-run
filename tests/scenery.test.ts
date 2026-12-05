import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DRAUGHT, DRESSING_CLEARANCE, placeBoats, placeDressing, placeLandmarks, scatterUndergrowth, standingTrees } from '../src/game/scenery.ts';
import { MODEL_FILES } from '../src/game/sceneryAssets.ts';
import { TrailMap, TREE_EXCLUSION, TREE_MIN_GROUND } from '../src/trail/map.ts';

const map = new TrailMap();
const roadDistance = (x: number, z: number) => Math.min(...map.lut.map((p) => Math.hypot(p.pos.x - x, p.pos.z - z)));

/** Points covering a circle, for sampling the ground under a model. */
const disc = (x: number, z: number, radius: number) =>
  Array.from({ length: 145 }, (_, i) => {
    const r = radius * Math.sqrt(i / 144);
    return [x + r * Math.cos(i * 2.4), z + r * Math.sin(i * 2.4)] as const;
  });

describe('scenery layout', () => {
  it('is the same every time', () => {
    const other = new TrailMap();
    expect(placeDressing(other)).toEqual(placeDressing(map));
    expect(placeBoats(other)).toEqual(placeBoats(map));
    expect(placeLandmarks(other)).toEqual(placeLandmarks(map));
    expect(scatterUndergrowth(other, 'bush')).toEqual(scatterUndergrowth(map, 'bush'));
  });

  it('places the waterfall, lighthouse, and pier clear of the road and grounded properly', () => {
    const landmarks = placeLandmarks(map);
    expect(landmarks.map((l) => l.id)).toEqual(['waterfall', 'lighthouse', 'pier']);
    for (const lm of landmarks) {
      expect(roadDistance(lm.x, lm.z) - lm.radius, lm.id).toBeGreaterThanOrEqual(DRESSING_CLEARANCE);
    }

    const waterfall = landmarks.find((l) => l.id === 'waterfall')!;
    expect(waterfall.groundY).toBeGreaterThan(1);
    expect(waterfall.topY).toBeGreaterThan(waterfall.groundY + 10);

    const lighthouse = landmarks.find((l) => l.id === 'lighthouse')!;
    expect(lighthouse.groundY).toBeGreaterThan(5);
    expect(lighthouse.topY).toBeGreaterThan(lighthouse.groundY + 15);
    for (const [x, z] of disc(lighthouse.x, lighthouse.z, lighthouse.radius)) {
      expect(map.terrain.heightAt(x, z)).toBeGreaterThan(lighthouse.y);
    }

    const pier = landmarks.find((l) => l.id === 'pier')!;
    expect(pier.endX).toBeDefined();
    expect(pier.endZ).toBeDefined();
    expect(map.terrain.heightAt(pier.x, pier.z)).toBeGreaterThan(0);
    expect(pier.y).toBeGreaterThan(0.5);
    expect(map.terrain.heightAt(pier.endX!, pier.endZ!)).toBeLessThan(-2);
    expect(roadDistance(pier.endX!, pier.endZ!) - pier.radius).toBeGreaterThanOrEqual(DRESSING_CLEARANCE);

    for (const tree of standingTrees(map))
      for (const lm of landmarks) expect(Math.hypot(tree.x - lm.x, tree.z - lm.z), lm.id).toBeGreaterThanOrEqual(lm.radius + 1.2);
  });

  it('dresses the line clear of the road and of the spectators, standing on the ground', () => {
    const dressing = placeDressing(map);
    for (const name of MODEL_FILES.dressing) expect(dressing.some((p) => p.name === name), name).toBe(true);
    expect(dressing.filter((p) => p.name === 'grandStandCovered')).toHaveLength(3);
    for (const p of dressing) {
      expect(roadDistance(p.x, p.z) - p.radius, p.name).toBeGreaterThanOrEqual(DRESSING_CLEARANCE);
      if (p.name === 'barrierRed') continue; // stands on the paving
      for (const [x, z] of disc(p.x, p.z, p.radius)) {
        const ground = map.terrain.heightAt(x, z);
        expect(ground - p.y, p.name).toBeLessThan(0.7);
        expect(ground - p.y, p.name).toBeGreaterThan(-0.1);
      }
    }
    for (const tree of standingTrees(map))
      for (const p of dressing) expect(Math.hypot(tree.x - p.x, tree.z - p.z)).toBeGreaterThanOrEqual(p.radius + 1.2);
    expect(map.trees.length - standingTrees(map).length).toBeLessThan(30);
  });

  it('floats boats and buoys on open water', () => {
    const boats = placeBoats(map);
    expect(boats).toHaveLength(24);
    for (const boat of boats)
      for (const [x, z] of disc(boat.x, boat.z, boat.radius)) expect(map.terrain.heightAt(x, z), boat.name).toBeLessThan(-DRAUGHT + 0.2);
  });

  it('keeps bushes and rocks off the road and out of the sea', () => {
    for (const kind of ['bush', 'rock'] as const) {
      const spots = scatterUndergrowth(map, kind);
      expect(spots.length).toBeGreaterThan(100);
      for (const spot of spots) {
        expect(roadDistance(spot.x, spot.z)).toBeGreaterThanOrEqual(TREE_EXCLUSION);
        expect(spot.y).toBeGreaterThanOrEqual(TREE_MIN_GROUND);
      }
    }
  });
});

describe('scenery models', () => {
  const folders = { trees: 'nature', bushes: 'nature', rocks: 'nature', boats: 'watercraft', dressing: 'racing' } as const;
  const files = [
    ...Object.entries(MODEL_FILES).flatMap(([group, names]) => {
      const folder = folders[group as keyof typeof folders];
      return names.map((name) => `${folder}/${name}.${folder === 'racing' ? 'gltf' : 'glb'}`);
    }),
    'city-industrial/windmill.glb',
  ];

  it('ships every model with its licence and the files it points to', () => {
    for (const file of files) {
      const [folder] = file.split('/');
      const root = `public/assets/kenney/${folder}`;
      const bytes = readFileSync(`public/assets/kenney/${file}`);
      const json = JSON.parse((file.endsWith('.gltf') ? bytes : bytes.subarray(20, 20 + bytes.readUInt32LE(12))).toString());
      for (const { uri } of [...(json.images ?? []), ...json.buffers]) if (uri) expect(existsSync(`${root}/${uri}`), `${file}: ${uri}`).toBe(true);
      expect(existsSync(`${root}/License.txt`), folder).toBe(true);
    }
  });
});
