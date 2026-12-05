import type { PoseSnapshot } from './detector/types.ts';

/** About six minutes of frames: far below the longest string a browser or Node can build or parse. */
const PART_CHARS = 100_000_000;
const BATCH_FRAMES = 300;

/**
 * Serializes frames as they arrive, so a long session never has to become one string. A full part
 * comes back from `push` as a complete `{ label, frames }` file, and recording goes on in a new one.
 */
export class Recorder {
  private readonly label: string;
  private readonly partChars: number;
  private batches: Blob[] = [];
  private pending: string[] = [];
  private chars = 0;

  constructor(label: string, partChars = PART_CHARS) {
    this.label = label;
    this.partChars = partChars;
  }

  push(snapshot: PoseSnapshot): Blob | undefined {
    const frame = JSON.stringify({ snapshot });
    this.pending.push(frame);
    this.chars += frame.length;
    if (this.chars >= this.partChars) return this.take();
    if (this.pending.length >= BATCH_FRAMES) this.flush();
    return undefined;
  }

  /** The frames not yet handed out as a file, or undefined when there are none. */
  take(): Blob | undefined {
    this.flush();
    if (!this.batches.length) return undefined;
    const parts: BlobPart[] = [`{"label":${JSON.stringify(this.label)},"frames":[`];
    for (const [index, batch] of this.batches.entries()) parts.push(index ? ',' : '', batch);
    parts.push(']}');
    this.batches = [];
    this.chars = 0;
    return new Blob(parts, { type: 'application/json' });
  }

  private flush(): void {
    if (this.pending.length) this.batches.push(new Blob([this.pending.join(',')]));
    this.pending = [];
  }
}
