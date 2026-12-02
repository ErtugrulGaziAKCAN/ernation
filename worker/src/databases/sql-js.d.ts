/** sql.js's browser build (SQL mode, sql-runner.ts): it ships no types; the runner types what it uses. */
declare module 'sql.js/dist/sql-wasm-browser.js' {
  const initSqlJs: (config: unknown) => Promise<unknown>;
  export default initSqlJs;
}

/** WebAssembly files are bundled as compiled modules (wrangler's CompiledWasm rule). */
declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}
