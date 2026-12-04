#!/usr/bin/env node
// Fuel metering for sql.js (Plan 7 Task 8, review round 1, P7-R95): SQL mode's statement-time
// budget. SQLite's progress callback runs only between virtual-machine opcodes, and one opcode
// can do work proportional to a 1 MB value (length(), upper(), a column read) or worse (trim(),
// instr(), GLOB classes, json_patch), so a budget of opcodes does not bound CPU. This rewrites
// sql.js's WebAssembly once, at build time (Workers compile no WebAssembly at run time), so that
// every loop iteration and every byte a bulk-memory copy or fill moves spends fuel from one
// exported mutable i32 global `fuel`; when it falls below zero the code traps (`unreachable`).
// SqlRunner sets the fuel before each statement and treats the trap as `sql_timeout` (and drops
// the instance: a trap may stop SQLite halfway).
//
// It writes the files SqlRunner (src/sql/runner.ts, the `ernation-sql` Worker) loads, all into
// worker/src/sql and generated from the pinned sql.js: metered.wasm (the metered module) and
// - glue.js: sql.js's browser glue wrapped in a factory. sql.js caches its one instance in a
//   module variable; after a fuel trap the runner needs a fresh instance, so each factory call
//   evaluates the glue anew.
// - progress.wasm, function.wasm: 32- and 33-byte modules that import a JS function
//   (`e.f`: `(i32) -> i32`, SQLite's progress callback; `(i32, i32, i32) -> void`, an SQL function's
//   xFunc) and export it, so the JS function can go into the wasm table (Workers compile no
//   WebAssembly at run time; sql.js's addFunction would).
//
// Usage: node worker/scripts/sql-meter.mjs            writes the four files into worker/src/sql
//        node worker/scripts/sql-meter.mjs --check    exits 1 when a committed file differs
// The input is node_modules/sql.js/dist/sql-wasm-browser.{wasm,js} (sql.js pinned in worker/package.json).
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DIR = join(here, '../src/sql');

/** One fuel unit per loop iteration; a bulk copy or fill spends (bytes >> BULK_SHIFT) more. */
export const BULK_SHIFT = 6;
/** The WebAssembly memory in 64 KB pages: 6 MB to start, 16 MB at most (SQL mode's `sql.js heap`, P7-R106). */
export const MEMORY_MIN = 96;
export const MEMORY_MAX = 256;

function readU32(b, p) {
  let r = 0, shift = 0, byte;
  do { byte = b[p++]; r |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
  return [r >>> 0, p];
}
function skipLeb(b, p) { while (b[p++] & 0x80); return p; }
function u32(n) {
  const out = [];
  do { let byte = n & 0x7f; n >>>= 7; if (n !== 0) byte |= 0x80; out.push(byte); } while (n !== 0);
  return out;
}
const name = (s) => [...u32(Buffer.byteLength(s)), ...Buffer.from(s)];

/** The metered module's bytes for sql.js's `input` bytes. */
export function meter(input) {
  const b = input;
  if (b.readUInt32LE(0) !== 0x6d736100 || b.readUInt32LE(4) !== 1) throw new Error('not a wasm module');
  const sections = [];
  let p = 8;
  while (p < b.length) {
    const id = b[p++];
    let size;
    [size, p] = readU32(b, p);
    sections.push({ id, body: b.subarray(p, p + size) });
    p += size;
  }
  const sec = (id) => sections.find((s) => s.id === id);
  // Function types and each defined function's type: the new local's index is after the params.
  const types = [];
  {
    const t = sec(1).body;
    let q, n;
    [n, q] = readU32(t, 0);
    for (let i = 0; i < n; i++) {
      if (t[q++] !== 0x60) throw new Error('type');
      let np, nr;
      [np, q] = readU32(t, q); q += np;
      [nr, q] = readU32(t, q); q += nr;
      types.push(np);
    }
  }
  let importedFuncs = 0, importedGlobals = 0;
  if (sec(2)) {
    const t = sec(2).body;
    let q, n;
    [n, q] = readU32(t, 0);
    for (let i = 0; i < n; i++) {
      let l; [l, q] = readU32(t, q); q += l; [l, q] = readU32(t, q); q += l;
      const kind = t[q++];
      if (kind === 0) { q = skipLeb(t, q); importedFuncs++; }
      else if (kind === 1) { q++; const f = t[q++]; q = skipLeb(t, q); if (f & 1) q = skipLeb(t, q); }
      else if (kind === 2) { const f = t[q++]; q = skipLeb(t, q); if (f & 1) q = skipLeb(t, q); }
      else if (kind === 3) { q += 2; importedGlobals++; }
      else throw new Error('import kind ' + kind);
    }
  }
  const funcTypes = [];
  {
    const t = sec(3).body;
    let q, n;
    [n, q] = readU32(t, 0);
    for (let i = 0; i < n; i++) { let ti; [ti, q] = readU32(t, q); funcTypes.push(ti); }
  }
  // The memory: SQL mode's runner sets its size (review round 2, N5): MEMORY_MIN pages to start
  // (sql.js's stack and data fit in the first ~5.1 MB; it grows on demand), at most MEMORY_MAX
  // (a growth past it fails, malloc answers NULL and SQLite `out of memory`).
  const msec = sec(5);
  {
    let q = 0, n; [n, q] = readU32(msec.body, q);
    if (n !== 1 || (msec.body[q] & ~1) !== 0) throw new Error('memory section');
    msec.body = Buffer.from([0x01, 0x01, ...u32(MEMORY_MIN), ...u32(MEMORY_MAX)]);
  }
  // The fuel global: appended to the Global section (mutable i32, starting at 2^31 - 1), exported as `fuel`.
  const gsec = sec(6);
  let definedGlobals = 0, gRest;
  if (gsec) { [definedGlobals, gRest] = readU32(gsec.body, 0); gsec.body = Buffer.from([...u32(definedGlobals + 1), ...gsec.body.subarray(gRest), 0x7f, 0x01, 0x41, 0xff, 0xff, 0xff, 0xff, 0x07, 0x0b]); }
  else throw new Error('no global section');
  const G = u32(importedGlobals + definedGlobals);
  const esec = sec(7);
  {
    let n, q; [n, q] = readU32(esec.body, 0);
    esec.body = Buffer.from([...u32(n + 1), ...esec.body.subarray(q), ...name('fuel'), 0x03, ...G]);
  }
  const stats = { loops: 0, bulk: 0, functions: 0 };
  // Code: per function, one more i32 local (the bulk length), fuel at every loop and bulk op.
  const csec = sec(10);
  {
    const c = csec.body;
    let q, n;
    [n, q] = readU32(c, 0);
    const out = [...u32(n)];
    for (let f = 0; f < n; f++) {
      let size; [size, q] = readU32(c, q);
      const end = q + size;
      let r = q;
      let nl; [nl, r] = readU32(c, r);
      let locals = types[funcTypes[f]];
      const decl = [];
      for (let i = 0; i < nl; i++) { const s = r; let cnt; [cnt, r] = readU32(c, r); r++; locals += cnt; decl.push(...c.subarray(s, r)); }
      const T = u32(locals);
      const body = [...u32(nl + 1), ...decl, 0x01, 0x7f];
      const LOOP_FUEL = [0x23, ...G, 0x41, 0x01, 0x6b, 0x24, ...G, 0x23, ...G, 0x41, 0x00, 0x48, 0x04, 0x40, 0x00, 0x0b];
      const BULK_FUEL = [0x22, ...T, 0x23, ...G, 0x20, ...T, 0x41, BULK_SHIFT, 0x76, 0x6b, 0x24, ...G];
      let s = r;
      const flush = (to) => { body.push(...c.subarray(s, to)); s = to; };
      while (r < end) {
        const op = c[r];
        const at = r++;
        switch (op) {
          case 0x02: case 0x04: case 0x03: {
            // blocktype: 0x40, a value type, or an s33 type index
            if (c[r] === 0x40 || (c[r] >= 0x6f && c[r] <= 0x7f)) r++; else r = skipLeb(c, r);
            if (op === 0x03) { flush(r); body.push(...LOOP_FUEL); stats.loops++; }
            break;
          }
          // Tail calls loop without a `loop` (unmetered): refused, as is anything this decoder does not know (review round 2, N6).
          case 0x12: case 0x13: throw new Error(`tail call 0x${op.toString(16)} in function ${f}`);
          case 0x0c: case 0x0d: case 0x10: case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0xd2:
            r = skipLeb(c, r); break;
          case 0x11: r = skipLeb(c, r); r = skipLeb(c, r); break;
          case 0x0e: { let k; [k, r] = readU32(c, r); for (let i = 0; i <= k; i++) r = skipLeb(c, r); break; }
          case 0x1c: { let k; [k, r] = readU32(c, r); r += k; break; }
          case 0x3f: case 0x40: r++; break;
          case 0x41: case 0x42: r = skipLeb(c, r); break;
          case 0x43: r += 4; break;
          case 0x44: r += 8; break;
          case 0xd0: r++; break;
          case 0xfc: {
            let sub; [sub, r] = readU32(c, r);
            if (sub <= 7) break;
            if (sub === 8) { r = skipLeb(c, r); r++; break; }
            if (sub === 9 || sub === 13 || sub === 15 || sub === 16 || sub === 17) { r = skipLeb(c, r); break; }
            if (sub === 10 || sub === 11) {
              // memory.copy / memory.fill: the length is on top of the stack.
              flush(at); body.push(...BULK_FUEL); stats.bulk++;
              r += sub === 10 ? 2 : 1; break;
            }
            if (sub === 12 || sub === 14) { r = skipLeb(c, r); r = skipLeb(c, r); break; }
            throw new Error('0xfc ' + sub);
          }
          default:
            if (op >= 0x28 && op <= 0x3e) {
              // memarg: alignment, offset; bit 6 of the alignment names a memory (multi-memory): refused (N6).
              let align; [align, r] = readU32(c, r);
              if (align & 0x40) throw new Error(`multi-memory access in function ${f}`);
              r = skipLeb(c, r); break;
            }
            if (op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1) break;
            throw new Error(`opcode 0x${op.toString(16)} in function ${f}`);
        }
      }
      flush(end);
      out.push(...u32(body.length), ...body);
      q = end;
      stats.functions++;
    }
    csec.body = Buffer.from(out);
  }
  const parts = [b.subarray(0, 8)];
  for (const s of sections) parts.push(Buffer.from([s.id, ...u32(s.body.length)]), s.body);
  return { bytes: Buffer.concat(parts), stats };
}

/** A module that imports `e.f` of one function type and exports it as `f` (no code of its own). */
export function trampoline(params, results) {
  const type = [0x60, ...u32(params.length), ...params, ...u32(results.length), ...results];
  const section = (id, body) => [id, ...u32(body.length), ...body];
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [0x01, ...type]),
    ...section(2, [0x01, ...name('e'), ...name('f'), 0x00, 0x00]),
    ...section(7, [0x01, ...name('f'), 0x00, 0x00]),
  ]);
}

/** sql.js's glue as an ES module whose default export makes a fresh copy (its own instance cache). */
export function glue(source, version) {
  return Buffer.from(
    `// Generated by worker/scripts/sql-meter.mjs from sql.js ${version} dist/sql-wasm-browser.js (MIT license,\n` +
      '// Copyright (c) 2017 sql.js authors, https://github.com/sql-js/sql.js). Do not edit: run the script.\n' +
      '// Each call evaluates the glue anew and returns its initSqlJs (sql.js keeps one instance per evaluation).\n' +
      '/* eslint-disable */\n' +
      'export default function sqlJsFactory() {\n' +
      '  var module = { exports: {} };\n' +
      '  var exports = module.exports;\n' +
      source +
      '\n  return module.exports;\n}\n',
  );
}

/** Every generated file: name → bytes. */
export function outputs(read) {
  const wasm = read('sql.js/dist/sql-wasm-browser.wasm');
  const version = JSON.parse(read('sql.js/package.json').toString()).version;
  const metered = meter(wasm);
  return {
    files: {
      'metered.wasm': metered.bytes,
      'glue.js': glue(read('sql.js/dist/sql-wasm-browser.js').toString(), version),
      'progress.wasm': trampoline([0x7f], [0x7f]),
      'function.wasm': trampoline([0x7f, 0x7f, 0x7f], []),
    },
    stats: metered.stats,
    input: wasm.length,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const require = createRequire(join(here, '../package.json'));
  const root = dirname(dirname(require.resolve('sql.js/dist/sql-wasm-browser.wasm')));
  const { files, stats, input } = outputs((p) => readFileSync(join(root, p.replace(/^sql\.js\//, ''))));
  for (const [f, bytes] of Object.entries(files)) if (f.endsWith('.wasm')) new WebAssembly.Module(bytes); // valid
  if (process.argv.includes('--check')) {
    // The decoder refuses what it cannot meter (N6): a tail call and a multi-memory access, in one-function modules.
    const one = (body) => {
      const code = [0x01, body.length + 2, 0x00, ...body, 0x0b];
      return Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 6, 6, 1, 0x7f, 1, 0x41, 0, 0x0b, 7, 1, 0, 10, code.length, ...code]);
    };
    const refuses = (body) => { try { meter(one(body)); return false; } catch { return true; } };
    if (!refuses([0x12, 0x00]) || !refuses([0x13, 0x00, 0x00]) || !refuses([0x41, 0x00, 0x28, 0x42, 0x00, 0x00, 0x1a]) || refuses([0x41, 0x00, 0x28, 0x02, 0x00, 0x1a])) {
      console.log('the metering decoder accepts a tail call or a multi-memory access');
      process.exit(1);
    }
    const stale = Object.entries(files).filter(([f, bytes]) => Buffer.compare(readFileSync(join(DIR, f)), bytes) !== 0).map(([f]) => f);
    console.log(stale.length ? `stale: ${stale.join(', ')}; run node worker/scripts/sql-meter.mjs` : 'SQL mode files are up to date');
    process.exit(stale.length ? 1 : 0);
  }
  for (const [f, bytes] of Object.entries(files)) writeFileSync(join(DIR, f), bytes);
  console.log(`wrote ${Object.keys(files).join(', ')} into src/sql: metered.wasm ${files['metered.wasm'].length} bytes (${input} in), ${stats.functions} functions, ${stats.loops} loops, ${stats.bulk} bulk ops metered`);
}
