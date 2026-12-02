// A chart as a file (Plan 5 Task 7, parity "PNG/SVG"): the SVG with its computed styles inlined
// (the theme's CSS variables become colours, so the file looks the same outside the app), and a
// PNG drawn from that SVG on a canvas. No eval and no inline script (CSP `script-src 'self'`):
// the SVG is serialized, loaded as a blob: image (img-src blob:) and drawn. The file holds only what
// the screen shows (review I2): no option, person or page ids, raw values, accessible summary,
// roles or test hooks; the PNG stays within Safari's canvas area (review M4).

/** The style properties an SVG drawing needs to look the same as a file. */
const STYLE_PROPS = [
  'fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity',
  'font-family', 'font-size', 'font-weight', 'text-anchor', 'dominant-baseline', 'visibility',
] as const;
const SVG_NS = 'http://www.w3.org/2000/svg';
/** Attributes that are not drawing: ids and values (data-*), the accessible summary (aria-*), role, id, class, tabindex. */
const DROPPED = /^(data-|aria-|role$|id$|class$|tabindex$)/i;
/** The largest canvas Safari draws (4096 × 4096 px); larger ones give no PNG. */
export const MAX_CANVAS_AREA = 16_777_216;
/** Chromium's and Safari's longest canvas side. */
const MAX_CANVAS_SIDE = 16_384;

/** A copy of `svg` with every element's computed style written on it and the page background behind it. */
function standalone(svg: SVGSVGElement): { node: SVGSVGElement; width: number; height: number } {
  const node = svg.cloneNode(true) as SVGSVGElement;
  const from = [svg, ...svg.querySelectorAll('*')];
  const to = [node, ...node.querySelectorAll('*')];
  // What the screen alone needs (the hover overlay) stays out of the file.
  const skipped: Element[] = [];
  from.forEach((el, i) => {
    const target = to[i] as SVGElement;
    if (el.getAttribute('data-export') === 'skip') skipped.push(target);
    const cs = getComputedStyle(el);
    // Only drawing attributes stay: data-*, aria-*, role, id, class and tabindex go.
    for (const attr of [...target.getAttributeNames()]) if (DROPPED.test(attr)) target.removeAttribute(attr);
    // A colour named by a theme variable is the inlined style's now.
    for (const attr of ['fill', 'stroke']) if (target.getAttribute(attr)?.includes('var(')) target.removeAttribute(attr);
    target.setAttribute('style', STYLE_PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(';'));
  });
  for (const el of skipped) el.remove();
  const box = svg.getBoundingClientRect();
  const width = Math.max(1, Math.round(Number(svg.getAttribute('width')) || box.width));
  const height = Math.max(1, Math.round(Number(svg.getAttribute('height')) || box.height));
  // The serializer writes the root's namespace (xmlns) itself, once.
  node.setAttribute('width', String(width));
  node.setAttribute('height', String(height));
  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', '100%');
  bg.setAttribute('height', '100%');
  bg.setAttribute('fill', getComputedStyle(svg).getPropertyValue('--bg').trim() || '#ffffff');
  node.insertBefore(bg, node.firstChild);
  return { node, width, height };
}

/** The chart as SVG text: what the file holds. */
export function svgText(svg: SVGSVGElement): string {
  return new XMLSerializer().serializeToString(standalone(svg).node);
}

/** The chart as an SVG file. */
export function toSvg(svg: SVGSVGElement): Blob {
  return new Blob([svgText(svg)], { type: 'image/svg+xml' });
}

/** The scale a `width` × `height` drawing can take, at most `scale`, within the canvas limits. */
export function pngScale(width: number, height: number, scale: number): number {
  return Math.min(scale, Math.sqrt(MAX_CANVAS_AREA / (width * height)), MAX_CANVAS_SIDE / width, MAX_CANVAS_SIDE / height);
}

/** The chart as a PNG at `scale` times its size on screen, less when that would pass the canvas limits. */
export function toPng(svg: SVGSVGElement, scale: 2): Promise<Blob> {
  const { node, width, height } = standalone(svg);
  const k = pngScale(width, height, scale);
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(node)], { type: 'image/svg+xml' }));
  return new Promise<Blob>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(width * k);
      canvas.height = Math.floor(height * k);
      const g = canvas.getContext('2d');
      if (!g) {
        URL.revokeObjectURL(url);
        return reject(new Error('no canvas'));
      }
      g.scale(k, k);
      g.drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no png'))), 'image/png');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('svg not drawn'));
    };
    img.src = url;
  });
}

/** A file name from a view's name: characters file systems refuse become "-". */
export function fileName(name: string, ext: 'svg' | 'png'): string {
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim() || 'chart';
  return `${base}.${ext}`;
}

/** Saves `blob` as `name` through a download link. */
export function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
