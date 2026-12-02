import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKS } from './checks';
import { CELLS, OUT } from './matrix';
import type { ScreenResult } from './sweep.spec';

// Global teardown of the sweep: one HTML page (e2e/.sweep/index.html) that
// tiles every screenshot by screen and cell with a pass/fail mark per check,
// the findings under each failing tile and the intentional ellipses as notes.
// Failing screenshots are also copied to e2e/.sweep/failures/, which CI
// uploads with the page (passing tiles then show their marks only).

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export default function summary() {
  const dir = join(OUT, 'results');
  if (!existsSync(dir)) return;
  const results: ScreenResult[] = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as ScreenResult[]);
  if (!results.length) return;
  mkdirSync(join(OUT, 'failures'), { recursive: true });
  // A merge of CI's shards (SWEEP_MERGE) has no start of its own: its page names no run time.
  const started = existsSync(join(OUT, 'started')) ? Number(readFileSync(join(OUT, 'started'), 'utf8')) : null;
  const minutes = started === null ? null : ((Date.now() - started) / 60_000).toFixed(1);
  const cells = CELLS.filter((c) => results.some((r) => r.cell === c.id));
  const screens = [...new Set(results.map((r) => r.screen))];
  const failing = results.filter((r) => r.findings.length);
  const ellipses = new Map<string, Set<string>>();
  for (const r of results) for (const n of r.ellipsis) (ellipses.get(r.screen) ?? ellipses.set(r.screen, new Set()).get(r.screen)!).add(`${n.target} — ${n.text}`);

  const tile = (r: ScreenResult | undefined, cellId: string) => {
    if (!r) return `<td class="none">—</td>`;
    const bad = r.findings.length > 0;
    let src = r.shot ? `shots/${r.shot}` : '';
    if (bad && r.shot && existsSync(join(OUT, 'shots', r.shot))) {
      copyFileSync(join(OUT, 'shots', r.shot), join(OUT, 'failures', r.shot));
      src = `failures/${r.shot}`;
    }
    const marks = CHECKS.map((c) => {
      const n = r.findings.filter((f) => f.check === c).length;
      return `<span class="mark ${n ? 'fail' : 'pass'}" title="${c}">${c}${n ? ` ${n}` : ''}</span>`;
    }).join('');
    const img = src ? `<a href="${esc(src)}"><img loading="lazy" src="${esc(src)}" alt="${esc(`${r.screen} ${cellId}`)}" onerror="this.parentElement.remove()"></a>` : '';
    const details = bad
      ? `<details><summary>${r.findings.length} findings</summary><ul>${r.findings.map((f) => `<li><b>${f.check}</b> ${esc(f.detail)}</li>`).join('')}</ul></details>`
      : '';
    return `<td class="${bad ? 'bad' : 'ok'}">${img}<div class="marks">${marks}</div><div class="ms">${(r.ms / 1000).toFixed(1)} s</div>${details}</td>`;
  };

  const rows = screens
    .map((s) => {
      const notes = ellipses.get(s);
      const note = notes?.size
        ? `<details class="notes"><summary>${notes.size} intentional ellipsis</summary><ul>${[...notes].map((n) => `<li>${esc(n)}</li>`).join('')}</ul></details>`
        : '';
      return `<tr><th scope="row">${esc(s)}<div class="who">${esc(results.find((r) => r.screen === s)!.who)}</div>${note}</th>${cells.map((c) => tile(results.find((r) => r.screen === s && r.cell === c.id), c.id)).join('')}</tr>`;
    })
    .join('\n');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ErNation UI sweep</title><style>
:root{--bg:#fff;--text:#2c2c2b;--muted:#5a5752;--line:#e6e5e3;--ok:#1d7a46;--ok-bg:#e6f4ea;--bad:#b3261e;--bad-bg:#fdecea}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--text:#f0efed;--muted:#c4c1bb;--line:#383836;--ok:#7fd1a0;--ok-bg:#1f3327;--bad:#ff9a92;--bad-bg:#3d2220}}
body{margin:0;padding:16px;background:var(--bg);color:var(--text);font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
h1{font-size:20px;margin:0 0 4px}.sum{color:var(--muted);margin:0 0 16px}.wrap{overflow-x:auto}
table{border-collapse:collapse}th,td{border:1px solid var(--line);padding:6px;vertical-align:top;text-align:left}
thead th{position:sticky;top:0;background:var(--bg);white-space:nowrap}tbody th{min-width:160px;max-width:220px}
td{width:250px}img{display:block;width:240px;border:1px solid var(--line);border-radius:4px}
td.bad{background:var(--bad-bg)}.who,.ms{color:var(--muted);font-weight:400;font-size:12px}
.marks{display:flex;flex-wrap:wrap;gap:3px;margin-top:4px}.mark{font-size:11px;padding:0 4px;border-radius:3px}
.mark.pass{color:var(--ok);background:var(--ok-bg)}.mark.fail{color:var(--bad);background:var(--bad-bg);font-weight:600;outline:1px solid var(--bad)}
details{margin-top:4px;font-size:12px}ul{margin:4px 0;padding-left:16px}li{word-break:break-word}.notes{font-weight:400}
</style></head><body>
<h1>ErNation UI sweep</h1>
<p class="sum">${screens.length} screens × ${cells.length} cells = ${results.length} screenshots · ${failing.length ? `<b>${failing.length} failing</b>` : 'all passing'} · ${minutes === null ? 'merged from the CI shards' : `${minutes} min`} · checks: ${CHECKS.join(', ')}</p>
<div class="wrap"><table><thead><tr><th>screen</th>${cells.map((c) => `<th>${esc(c.id)}</th>`).join('')}</tr></thead><tbody>
${rows}
</tbody></table></div></body></html>`;
  writeFileSync(join(OUT, 'index.html'), html);
  console.log(`sweep summary: ${join(OUT, 'index.html')} (${screens.length} screens × ${cells.length} cells, ${failing.length} failing${minutes === null ? '' : `, ${minutes} min`})`);
}
