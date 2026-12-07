// @vitest-environment jsdom
import './jsdom-editor-env';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { usePageBleed } from '../src/page/page-bleed';

// The inline tables and boards reach past the text column through --db-bleed-* on the page frame (page-bleed.ts); on a phone the
// frame is the text column's width, so `off` leaves the variables unset and the CSS fallbacks (0 px) apply.

function frameWithColumn() {
  const frame = document.createElement('div');
  const column = document.createElement('div');
  column.className = 'page-column';
  frame.append(column);
  document.body.append(frame);
  frame.getBoundingClientRect = () => ({ left: 0, right: 600, top: 0, bottom: 0, width: 600, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
  column.getBoundingClientRect = () => ({ left: 100, right: 500, top: 0, bottom: 0, width: 400, height: 0, x: 100, y: 0, toJSON() {} }) as DOMRect;
  return frame;
}
function mount(frame: HTMLElement, opts?: { off?: boolean }) {
  const root = createRoot(document.createElement('div'));
  function Probe() {
    usePageBleed(frame, opts);
    return null;
  }
  act(() => root.render(createElement(Probe)));
  return root;
}

describe('usePageBleed', () => {
  it('on measures them as before', () => {
    const frame = frameWithColumn();
    const root = mount(frame);
    expect(frame.style.getPropertyValue('--db-bleed-start')).toBe('100px');
    expect(frame.style.getPropertyValue('--db-bleed-end')).toBe('100px');
    expect(frame.style.getPropertyValue('--db-bleed-pad')).toBe('0px');
    act(() => root.unmount());
  });

  it('off removes the bleed variables', () => {
    const frame = frameWithColumn();
    frame.style.setProperty('--db-bleed-start', '100px');
    frame.style.setProperty('--db-bleed-end', '100px');
    frame.style.setProperty('--db-bleed-pad', '24px');
    const root = mount(frame, { off: true });
    expect(frame.style.getPropertyValue('--db-bleed-start')).toBe('');
    expect(frame.style.getPropertyValue('--db-bleed-end')).toBe('');
    expect(frame.style.getPropertyValue('--db-bleed-pad')).toBe('');
    act(() => root.unmount());
  });
});
