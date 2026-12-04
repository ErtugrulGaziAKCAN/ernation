// esbuild plugin for the Node benches: a `.wasm` import (wrangler's CompiledWasm rule; sql.js and
// the progress and function trampolines of SQL mode, src/sql/runner.ts) becomes a module whose default
// export is the compiled WebAssembly.Module, as workerd hands it to the Worker.
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';

export const wasmModules = {
  name: 'wasm-modules',
  setup(b) {
    b.onResolve({ filter: /\.wasm$/ }, (args) => {
      const path = args.path.startsWith('.') ? resolve(args.resolveDir, args.path) : createRequire(resolve(args.resolveDir, 'x.js')).resolve(args.path);
      return { path, namespace: 'wasm-module' };
    });
    b.onLoad({ filter: /.*/, namespace: 'wasm-module' }, (args) => ({
      contents: `import { readFileSync } from 'node:fs'; export default new WebAssembly.Module(readFileSync(${JSON.stringify(args.path)}));`,
      loader: 'js',
      resolveDir: dirname(args.path),
    }));
  },
};
