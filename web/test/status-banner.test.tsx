import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusBanner } from '../src/editor/StatusBanner';
import { setLocale } from '../src/i18n';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';
import type { RoomView } from '../src/page/page-state';

// The line above the page body during the owner's maintenance (P8-R105): the room refused the socket
// with 1013, so the page says maintenance is in progress instead of a plain "reconnecting".

const view = (over: Partial<RoomView>): RoomView => ({ status: 'reconnecting', readonly: false, tooLarge: false, ended: null, ...over });

describe('StatusBanner during maintenance', () => {
  afterEach(() => setLocale('tr'));

  it('says maintenance is in progress, in place of reconnecting, in both languages', () => {
    setLocale('tr');
    const trHtml = renderToStaticMarkup(<StatusBanner room={view({ maintenance: true })} />);
    expect(trHtml).toContain('data-testid="room-maintenance"');
    expect(trHtml).toContain('Bakım yapılıyor');
    expect(trHtml).not.toContain('room-reconnecting');
    setLocale('en');
    expect(renderToStaticMarkup(<StatusBanner room={view({ maintenance: true })} />)).toContain('Maintenance in progress');
  });

  it('without maintenance a lost socket still says reconnecting', () => {
    const html = renderToStaticMarkup(<StatusBanner room={view({})} />);
    expect(html).toContain('room-reconnecting');
    expect(html).not.toContain('room-maintenance');
  });
});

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
