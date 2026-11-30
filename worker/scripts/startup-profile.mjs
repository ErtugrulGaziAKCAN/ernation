#!/usr/bin/env node
// Cold-start profile of the Worker (Plan 4 Task 0, ruling R31).
//
// Bundles the Worker exactly as `wrangler deploy --dry-run --outdir` does, then imports the
// bundle in Node under --cpu-prof (workerd is V8 too) and prints the modules with the most
// self time while the module top levels run. The bundle is one file, so the profile is mapped
// back to source modules through the source map.
//
//   node scripts/startup-profile.mjs [--top N] [--keep]
//
// Node stands in for workerd: `cloudflare:workers` and the bundled .md text rule are stubbed
// by rewriting the two imports in a temp copy of the bundle. Absolute ms differ from the Worker's CPU clock; compare before/after.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, '..');
const args = process.argv.slice(2);
const top = Number(args[args.indexOf('--top') + 1]) || 15;

if (args.includes('--child')) {
  // Child: runs under --cpu-prof; imports the bundle and reports wall time of the import.
  const t0 = performance.now();
  await import(pathToFileURL(process.env.ERNATION_BUNDLE).href);
  console.log(`IMPORT_MS ${(performance.now() - t0).toFixed(1)}`);
  process.exit(0);
}

const out = mkdtempSync(path.join(tmpdir(), 'ernation-startup-'));
const prof = path.join(out, 'prof');
try {
  const build = spawnSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', path.join(out, 'bundle')], {
    cwd: workerDir,
    encoding: 'utf8',
  });
  if (build.status !== 0) throw new Error(`wrangler dry-run failed:\n${build.stdout}\n${build.stderr}`);
  const bundle = path.join(out, 'bundle', 'index.js');
  // Stand-ins for what workerd provides: cloudflare:workers and the bundled .md text module.
  writeFileSync(
    path.join(out, 'bundle', 'cf-stub.mjs'),
    'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n' +
      'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n' +
      'export const env = {};\n',
  );
  writeFileSync(path.join(out, 'bundle', 'text-stub.mjs'), 'export default "";\n');
  writeFileSync(
    bundle,
    readFileSync(bundle, 'utf8')
      .replace(/from "cloudflare:workers"/g, 'from "./cf-stub.mjs"')
      .replace(/from "\.\/[0-9a-f]+-instructions\.md"/g, 'from "./text-stub.mjs"'),
  );

  const run = spawnSync(
    process.execPath,
    ['--cpu-prof', '--cpu-prof-dir', prof, '--cpu-prof-interval', '100', fileURLToPath(import.meta.url), '--child'],
    { cwd: workerDir, encoding: 'utf8', env: { ...process.env, ERNATION_BUNDLE: bundle } },
  );
  if (run.status !== 0) throw new Error(`bundle import failed:\n${run.stdout}\n${run.stderr}`);
  const importMs = /IMPORT_MS (\S+)/.exec(run.stdout)?.[1];

  const profile = JSON.parse(readFileSync(path.join(prof, readdirSync(prof).find((f) => f.endsWith('.cpuprofile'))), 'utf8'));
  const map = JSON.parse(readFileSync(bundle + '.map', 'utf8'));

  // Generated line -> source file, from the source map's mappings (VLQ).
  const lineSource = decodeLineSources(map);
  const bundleUrl = pathToFileURL(realpathSync(bundle)).href;
  const selfByNode = new Map();
  const dt = profile.timeDeltas;
  profile.samples.forEach((id, i) => selfByNode.set(id, (selfByNode.get(id) ?? 0) + (dt[i] ?? 0)));

  const parentOf = new Map();
  for (const node of profile.nodes) for (const c of node.children ?? []) parentOf.set(c, node);
  const moduleOf = (cf) => {
    if (cf.url === bundleUrl) return lineSource[cf.lineNumber] ?? '(bundle)';
    if (cf.url.startsWith('node:') || cf.url === '') return null;
    return cf.url;
  };
  const isLib = (m) => !!m && !m.startsWith('(') && !/^(worker|shared)\//.test(m) && !m.includes('startup-profile');
  const causedBy = new Map();
  const byModule = new Map();
  let total = 0;
  for (const node of profile.nodes) {
    const us = selfByNode.get(node.id) ?? 0;
    if (!us) continue;
    total += us;
    const cf = node.callFrame;
    let name;
    if (cf.url === bundleUrl) name = lineSource[cf.lineNumber] ?? '(bundle)';
    else if (cf.url.startsWith('node:') || cf.url === '') name = '(node internals: module loading, parse, GC)';
    else name = cf.url;
    byModule.set(name, (byModule.get(name) ?? 0) + us);
    if (isLib(name)) {
      // Nearest ancestor frame that is the project's own code: who pulled the library in.
      let p = parentOf.get(node.id), who = '(unknown)';
      while (p) { const m = moduleOf(p.callFrame); if (m && !isLib(m) && /^(worker|shared)\//.test(m)) { who = m; break; } p = parentOf.get(p.id); }
      const k = name + ' <- ' + who;
      causedBy.set(k, (causedBy.get(k) ?? 0) + us);
    }
  }
  const rows = [...byModule].sort((a, b) => b[1] - a[1]).slice(0, top);
  console.log(`Top-level evaluation of the Worker bundle (import wall ${importMs} ms, sampled self ${(total / 1000).toFixed(1)} ms)`);
  const internals = byModule.get('(node internals: module loading, parse, GC)') ?? 0;
  console.log(`Worker code self time (the bundle and its libraries, without Node's own loading): ${((total - internals) / 1000).toFixed(1)} ms`);
  console.log('self ms | module');
  for (const [name, us] of rows) console.log(`${(us / 1000).toFixed(1).padStart(7)} | ${name}`);
  console.log('\nLibrary self time by the project module that pulled it in');
  for (const [name, us] of [...causedBy].sort((a, b) => b[1] - a[1]).slice(0, top)) console.log(`${(us / 1000).toFixed(1).padStart(7)} | ${name}`);
} finally {
  if (!args.includes('--keep')) rmSync(out, { recursive: true, force: true });
  else console.log(`kept ${out}`);
}

/** Maps each generated line (0-based) to the source file of its first segment. */
function decodeLineSources(map) {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lines = map.mappings.split(';');
  const res = new Array(lines.length);
  let src = 0;
  for (let l = 0; l < lines.length; l++) {
    const seg = lines[l].split(',')[0];
    if (!seg) continue;
    const vals = [];
    let shift = 0, val = 0;
    for (const ch of seg) {
      const d = B64.indexOf(ch);
      val += (d & 31) << shift;
      if (d & 32) shift += 5;
      else { vals.push(val & 1 ? -(val >> 1) : val >> 1); shift = 0; val = 0; }
    }
    if (vals.length > 1) { src += vals[1]; res[l] = normalize(map.sources[src]); }
  }
  // Lines without a mapping inherit the previous one.
  for (let l = 1; l < res.length; l++) res[l] ??= res[l - 1];
  return res;
}

function normalize(s) {
  const i = s.lastIndexOf('node_modules/');
  if (i >= 0) {
    const rest = s.slice(i + 'node_modules/'.length).split('/');
    return rest[0].startsWith('@') ? rest.slice(0, 2).join('/') : rest[0];
  }
  const j = s.search(/(worker|shared)\/src\//);
  return j >= 0 ? s.slice(j) : s.replace(/^(\.\.\/)+/, '');
}
