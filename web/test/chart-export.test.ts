// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { MAX_CANVAS_AREA, pngScale, svgText } from '../src/database/chart/export';

// The chart as a file (Task 7 review I2, M4, M10): only what the screen shows — no option, person
// or page ids, raw values, accessible summary, roles or test hooks — with text escaped, and a PNG
// that stays within Safari's canvas area.

const NS = 'http://www.w3.org/2000/svg';
const EVIL = '"><script>alert(1)</script>&';

function chart(): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg') as SVGSVGElement;
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Durum grafiği, Say. Başlanmadı: 63');
  svg.setAttribute('tabindex', '0');
  svg.setAttribute('width', '600');
  svg.setAttribute('height', '300');
  svg.setAttribute('class', 'chart-svg');
  svg.setAttribute('data-testid', 'chart-svg');
  const bar = document.createElementNS(NS, 'rect');
  for (const [k, v] of Object.entries({ x: '10', y: '20', width: '30', height: '40', fill: 'var(--chart-blue)', 'data-category': 'a1b2c3d4-0000-4000-8000-000000000001', 'data-series': 'tag-yazi', 'data-value': '63.25', id: 'bar-1', class: 'chart-mark' })) bar.setAttribute(k, v);
  const label = document.createElementNS(NS, 'text');
  label.setAttribute('data-testid', 'chart-category');
  const title = document.createElementNS(NS, 'title');
  title.textContent = EVIL;
  label.append(title, document.createTextNode(`Kısa ${EVIL}`));
  const hover = document.createElementNS(NS, 'g');
  hover.setAttribute('data-export', 'skip');
  hover.append(document.createElementNS(NS, 'rect'));
  svg.append(hover, bar, label);
  document.body.append(svg);
  return svg;
}

describe('chart export', () => {
  it('keeps the drawing and its visible text, escaped; drops ids, raw values, the summary, roles, test hooks and the hover overlay', () => {
    const text = svgText(chart());
    expect(text).toContain('<rect x="10" y="20" width="30" height="40"');
    expect(text).toContain('Kısa "&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;');
    expect(text).not.toContain('<script');
    for (const gone of ['data-', 'aria-', 'role=', ' id=', 'class=', 'tabindex', 'a1b2c3d4', 'tag-yazi', '63.25', 'Başlanmadı: 63', 'var(--']) expect(text).not.toContain(gone);
    // The background rect, the bar and nothing of the overlay.
    expect(text.match(/<rect/g)).toHaveLength(2);
    expect(text.match(/xmlns=/g)).toHaveLength(1);
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(new DOMParser().parseFromString(text, 'image/svg+xml').getElementsByTagName('parsererror')).toHaveLength(0);
  });

  it('a PNG stays within the canvas area: a tall chart takes a smaller scale', () => {
    expect(pngScale(1200, 400, 2)).toBe(2);
    const k = pngScale(1200, 5640, 2);
    expect(k).toBeLessThan(2);
    expect(1200 * k * 5640 * k).toBeLessThanOrEqual(MAX_CANVAS_AREA);
    expect(20000 * pngScale(20000, 100, 2)).toBeLessThanOrEqual(16384);
  });
});
