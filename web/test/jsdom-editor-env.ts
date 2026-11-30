import { memoryStorage } from './memory-storage';

// What jsdom lacks and the editor (Mantine, floating UI, ProseMirror, the theme store) asks for,
// installed before any editor module loads (imported first by the jsdom editor tests).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia;
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
globalThis.IntersectionObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
} as unknown as typeof IntersectionObserver;
const rect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} }) as DOMRect;
Range.prototype.getBoundingClientRect ??= rect;
Range.prototype.getClientRects ??= () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
document.elementFromPoint ??= () => null;
Element.prototype.scrollIntoView ??= () => {};
// Node's own (file-less) localStorage shadows jsdom's: BlockNote keeps toggle states there.
if (typeof window.localStorage?.getItem !== 'function') {
  Object.defineProperty(window, 'localStorage', { value: memoryStorage(), configurable: true });
}
