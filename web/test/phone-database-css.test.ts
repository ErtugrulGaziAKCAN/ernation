import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Phone follow-ups of Phase 3: finger-sized table rows and a quieter row page. The rules live in
// CSS, so the contract is read from the files (the e2e specs prove them in a phone browser).

const read = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');
/** The text of the last `@media (max-width: 767px) { … }` block of a file. */
const phoneBlock = (css: string) => css.slice(css.lastIndexOf('@media (max-width: 767px)'));

describe('phone database CSS', () => {
  it('table rows are as tall as a finger on a phone and unchanged elsewhere', () => {
    const theme = read('theme.css');
    expect(phoneBlock(theme)).toMatch(/--db-row-height:\s*var\(--touch-target\)/);
    // The desktop token is still 33 px (the first :root block).
    expect(theme.slice(0, theme.indexOf('@media (max-width: 767px)'))).toMatch(/--db-row-height:\s*33px/);
  });

  it('a property with no comments shows its add-comment button only while its row has focus', () => {
    const phone = phoneBlock(read('database/database.css'));
    expect(phone).toMatch(/\.prop-comment-button\[data-count='0'\]\s*\{\s*display:\s*none/);
    expect(phone).toMatch(/\.row-prop:focus-within \.prop-comment-button\[data-count='0'\]/);
  });
});
