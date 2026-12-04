// Prints finishing times on a hilly test course, with the player holding a steady speed.
import type { Course } from '../src/trail/types.ts';
import { TrailWorld } from '../src/trail/world.ts';

const course: Course = {
  length: 600,
  gradeAt: (s) => (s < 150 ? 0 : s < 250 ? 0.16 : s < 350 ? -0.12 : s < 450 ? 0.05 : -0.02),
  narrowAt: (s) => s >= 180 && s < 300,
};
for (const speed of [2.4, 2.8, 3.2]) {
  const world = new TrailWorld({ course, goal: 600, referenceSpeed: 3 });
  let distance = 0;
  for (let t = 0; t < 600 && world.standings().some((e) => e.finishS === undefined); t += 0.1) {
    distance += speed * 0.1;
    world.update(0.1, { distance, lane: 0, speed });
  }
  const table = world.standings().map((e) => `${e.place}. ${e.id} ${e.finishS?.toFixed(0)}s`);
  console.log(`jogador a ${speed} m/s: ${table.join(' | ')}`);
}
