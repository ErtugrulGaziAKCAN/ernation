import { describe, expect, it } from 'vitest';
import { pastedPageId } from '../src/database/LinkedViewPicker';

// "/Bağlantılı görünüm" reaches a database the sidebar tree does not hold (one below a row page) by
// its pasted address or id (Plan 5 Task 10, review M9).

const id = '3c3a0569-8cdf-4abd-9953-a2b8447dab71';

describe('pastedPageId', () => {
  it('reads a page id from an address, with a view or an anchor, or a bare id', () => {
    expect(pastedPageId(`https://ernation.test/p/${id}`)).toBe(id);
    expect(pastedPageId(`https://ernation.test/p/${id.toUpperCase()}?v=abc`)).toBe(id);
    expect(pastedPageId(`/p/${id}#b-x`)).toBe(id);
    expect(pastedPageId(` ${id} `)).toBe(id);
  });

  it('a title is no address', () => {
    expect(pastedPageId('Görevler')).toBeNull();
    expect(pastedPageId(`/p/${id}x`)).toBeNull();
  });
});
