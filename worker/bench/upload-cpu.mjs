#!/usr/bin/env node
// Worker CPU of a multipart file upload (POST /api/import/file, POST /v1/file_uploads/:id/send;
// P8-R112: production measured ~14 ms a MB, 132 ms for a 9.3 MB file, on a 10 ms plan). workerd
// does not report CPU locally, so, as mcp-cpu.mjs does, this runs the Worker's multipart code
// (esbuild, the same source) in Node, whose V8 is the engine Workers use, on bodies of 64 KB chunks
// and reports the JavaScript CPU the Worker spends on the body (process.cpuUsage): the part-header
// read, plus every chunk the Worker itself must pump when the part it hands on is a stream of its
// own making (the parser before P8-R112). The Files object's work (finding the end of the part,
// storing the chunks) is not the Worker's and is not counted.
//
// Usage: node worker/bench/upload-cpu.mjs [--runs 5] [--src <multipart.ts to measure>]
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const RUNS = Number(arg('--runs')) || 5;
const SRC = resolve(arg('--src') ?? join(here, '../src/files/multipart.ts'));

const out = mkdtempSync(join(tmpdir(), 'ernation-upload-cpu-'));
await build({ entryPoints: [SRC], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'multipart.mjs'), logLevel: 'error' });
const { filePart } = await import(pathToFileURL(join(out, 'multipart.mjs')).href);
rmSync(out, { recursive: true, force: true });

const enc = new TextEncoder();
const B = '----ernationBench';
const CHUNK = 64 * 1024;
const head = enc.encode(`--${B}\r\nContent-Disposition: form-data; name="name"\r\n\r\nrapor.pdf\r\n--${B}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/pdf\r\n\r\n`);
const tail = enc.encode(`\r\n--${B}--\r\n`);
const cpu = () => { const u = process.cpuUsage(); return u.user + u.system; };

/** A request whose body is the form around `mb` MB, served in CHUNK pieces from memory. */
function request(mb) {
  const file = new Uint8Array(mb * 1024 * 1024).fill(97);
  const chunks = [head];
  for (let at = 0; at < file.byteLength; at += CHUNK) chunks.push(file.subarray(at, at + CHUNK));
  chunks.push(tail);
  const length = chunks.reduce((n, c) => n + c.byteLength, 0);
  let i = 0;
  const body = new ReadableStream({ pull: (c) => (i < chunks.length ? c.enqueue(chunks[i++]) : c.close()) }, { highWaterMark: 0 });
  return { req: new Request('https://ernation.test/api/import/file', { method: 'POST', body, duplex: 'half', headers: { 'content-type': `multipart/form-data; boundary=${B}`, 'content-length': String(length) } }), length };
}

/** Reads a stream to its end (the Files object's side; not counted). */
async function drain(s) {
  const r = s.getReader();
  for (;;) if ((await r.read()).done) return;
}

async function once(mb) {
  const { req, length } = request(mb);
  const t0 = cpu();
  const part = await filePart(req, length);
  if (!part) throw new Error('no file part');
  let worker = cpu() - t0;
  if (part.body instanceof ReadableStream) {
    // The parser before P8-R112: the Worker pumps its own stream, every chunk through its JavaScript.
    const t1 = cpu();
    await drain(part.body);
    worker += cpu() - t1;
  } else {
    // Handed on unread: the Files object reads it (not the Worker's CPU).
    await drain(part.body.stream);
  }
  return worker / 1000;
}

console.log(`multipart upload, Worker JavaScript CPU (ms), median of ${RUNS}: ${SRC}`);
for (const mb of [1, 5, 10, 20]) {
  await once(mb); // warm-up
  const xs = [];
  for (let r = 0; r < RUNS; r++) xs.push(await once(mb));
  xs.sort((a, b) => a - b);
  console.log(`${String(mb).padStart(3)} MB  median ${xs[Math.floor(xs.length / 2)].toFixed(2)}  max ${xs.at(-1).toFixed(2)}`);
}
