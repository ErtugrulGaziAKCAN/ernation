// @vitest-environment jsdom
import './jsdom-editor-env';
import { describe, expect, it } from 'vitest';
import { linkForeignSubpages } from '../src/editor/paste';

// P4-R17 (b): a subpage block pasted into a page that is not its page's parent goes in as a
// link to that page (Plan 3's pageLink block); in the parent itself it stays a subpage block.

/** BlockNote's internal clipboard HTML of one subpage block (blocknote/html): props as data attributes. */
const html = (pageId: string) =>
  `<div class="bn-block-group" data-node-type="blockGroup"><div class="bn-block-outer" data-node-type="blockOuter" data-id="b1"><div class="bn-block" data-node-type="blockContainer" data-id="b1">` +
  `<div class="bn-block-content" data-content-type="subpage" data-page-id="${pageId}" data-label="Alt sayfa"></div></div></div></div>`;

describe('pasting a subpage block (P4-R17 b)', () => {
  it('pasting a subpage block into a page that is not its parent inserts a pageLink block to the same page', () => {
    const out = linkForeignSubpages(html('p-1'), () => false);
    expect(out).not.toBeNull();
    const doc = new DOMParser().parseFromString(out!, 'text/html');
    const el = doc.querySelector('[data-content-type]')!;
    expect(el.getAttribute('data-content-type')).toBe('pageLink');
    expect(el.getAttribute('data-page-id')).toBe('p-1');
    expect(el.getAttribute('data-label')).toBe('Alt sayfa');
  });

  it("pasting it into the page's parent keeps a subpage block", () => {
    expect(linkForeignSubpages(html('p-1'), (id) => id === 'p-1')).toBeNull();
  });
});
