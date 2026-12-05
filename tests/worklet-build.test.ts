import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

describe('production build', () => {
  // A worklet that throws while loading only shows up in a browser, as a missing processor.
  it('emits an RNNoise worklet that registers its processor, with the WASM as local files', async () => {
    const result = await build({
      root: fileURLToPath(new URL('..', import.meta.url)),
      logLevel: 'silent',
      build: { write: false },
    });
    const files = [result].flat().flatMap((bundle) => ('output' in bundle ? bundle.output : []));
    const worklet = files.find((file) => /rnnoise\.worklet.*\.js$/.test(file.fileName));
    expect(files.filter((file) => file.fileName.endsWith('.wasm'))).toHaveLength(2);

    const registered: string[] = [];
    // Only what an AudioWorkletGlobalScope offers.
    const scope = vm.createContext({
      AudioWorkletProcessor: class {},
      registerProcessor: (name: string) => registered.push(name),
      console,
    });
    const code = String(worklet && 'source' in worklet ? worklet.source : '');
    // A classic script cannot hold `import.meta`; the browser loads this as a module.
    vm.runInContext(code.replaceAll('import.meta.url', "'file:///worklet.js'"), scope);
    expect(registered).toEqual(['@sapphi-red/web-noise-suppressor/rnnoise']);
  }, 60_000);
});
