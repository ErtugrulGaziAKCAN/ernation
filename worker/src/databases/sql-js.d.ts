/** WebAssembly files are bundled as compiled modules (wrangler's CompiledWasm rule): sql-runner.ts. */
declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}
