import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StatusBanner } from '../src/editor/StatusBanner';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// The line above a page body when its room ended because this tab's editor is older than the room's
// schema (close 4426, P6-R77): it says the tab reloads, and offers Reload for when it did not.

describe('the update notice', () => {
  it('a room ended for an update says so and offers Reload', () => {
    const html = renderToStaticMarkup(<StatusBanner room={{ status: 'connecting', readonly: false, tooLarge: false, ended: 'update' }} />);
    expect(html).toContain('data-testid="room-update"');
    // (The test runs in the default locale; both have the strings.)
    const m = html.includes(tr.editor.update) ? tr : en;
    expect(html).toContain(m.editor.update);
    expect(html).toContain(`>${m.editor.reload}</button>`);
    expect(html).not.toContain(m.editor.noAccess);
    expect(tr.editor.update).toMatch(/yenileniyor/);
    expect(en.editor.update).toMatch(/Reloading/);
  });
});
