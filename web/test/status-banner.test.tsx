import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusBanner } from '../src/editor/StatusBanner';
import { setLocale } from '../src/i18n';
import type { RoomView } from '../src/page/page-state';

// The line above the page body during the owner's maintenance (P8-R105): the room refused the socket
// with 1013, so the page says maintenance is in progress instead of a plain "reconnecting".

const view = (over: Partial<RoomView>): RoomView => ({ status: 'reconnecting', readonly: false, tooLarge: false, ended: null, ...over });

describe('StatusBanner during maintenance', () => {
  afterEach(() => setLocale('tr'));

  it('says maintenance is in progress, in place of reconnecting, in both languages', () => {
    setLocale('tr');
    const tr = renderToStaticMarkup(<StatusBanner room={view({ maintenance: true })} />);
    expect(tr).toContain('data-testid="room-maintenance"');
    expect(tr).toContain('Bakım yapılıyor');
    expect(tr).not.toContain('room-reconnecting');
    setLocale('en');
    expect(renderToStaticMarkup(<StatusBanner room={view({ maintenance: true })} />)).toContain('Maintenance in progress');
  });

  it('without maintenance a lost socket still says reconnecting', () => {
    const html = renderToStaticMarkup(<StatusBanner room={view({})} />);
    expect(html).toContain('room-reconnecting');
    expect(html).not.toContain('room-maintenance');
  });
});
