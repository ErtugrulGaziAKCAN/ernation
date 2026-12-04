// Measures first vs warm request CPU of the bundle in Node (fresh process each run).
import { build } from 'esbuild';
import { wasmModules } from '../bench/wasm-node.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'ern-first-'));
await build({ entryPoints: [join(here, '../src/index.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'w.mjs'), loader: { '.md': 'text' }, logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [wasmModules, { name: 'shim', setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export class WorkerEntrypoint {} export class DurableObject {} export const env = {};', loader: 'js' })); } }] });
const w = (await import(pathToFileURL(join(out, 'w.mjs')).href)).default;
const ctx = { waitUntil() {}, passThroughOnException() {} };
const env = {};
const cpu = async (path) => { const c = process.cpuUsage(); const r = await w.fetch(new Request('https://x.test' + path), env, ctx); await r.text(); const d = process.cpuUsage(c); return (d.user + d.system) / 1000; };
if (process.env.PROF) {
  const insp = await import('node:inspector'); const ses = new insp.Session(); ses.connect();
  const post = (m, p) => new Promise((r) => ses.post(m, p, (e, x) => r(x)));
  await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: 50 }); await post('Profiler.start');
  await cpu('/api/health');
  const { profile } = await post('Profiler.stop');
  const self = new Map(); profile.samples.forEach((id, i) => self.set(id, (self.get(id) || 0) + profile.timeDeltas[i]));
  const par = new Map(); for (const n of profile.nodes) for (const c of n.children || []) par.set(c, n);
  const incl = new Map();
  for (const n of profile.nodes) { const s = self.get(n.id) || 0; if (!s) continue; const seen = new Set(); for (let x = n; x; x = par.get(x.id)) { const k = (x.callFrame.functionName || '(anon)') + ':' + x.callFrame.lineNumber + ' ' + x.callFrame.url.split('/').pop(); if (!seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) || 0) + s); } } }
  console.log([...incl].sort((a, b) => b[1] - a[1]).slice(0, 45).map(([k, v]) => (v / 1000).toFixed(2) + ' ' + k).join('\n'));
  process.exit(0);
}
const paths = process.argv.slice(2).length ? process.argv.slice(2) : ['/api/health', '/api/health', '/api/health', '/api/tree', '/api/tree'];
console.log(paths.map((p) => 0).length && (await (async () => { const r = []; for (const p of paths) r.push(`${p} ${(await cpu(p)).toFixed(2)}`); return r.join(' | '); })()));
