import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { openSettings, peopleTabRequest } from '../src/settings/settings-ui';
import { NavRow } from '../src/shell/Sidebar';

// The sidebar's Ayarlar row with the pending join requests badge (finding 9):
// the count is in the button's accessible name, and the row opens Kişiler ›
// Katılma istekleri.

describe('Ayarlar row with a pending-requests badge', () => {
  it('names the count in aria-label and the tooltip; without a badge the label alone names it', () => {
    const html = renderToStaticMarkup(<NavRow icon={null} label="Ayarlar" badge={2} badgeLabel="2 bekleyen katılma isteği" />);
    expect(html).toContain('aria-label="Ayarlar, 2 bekleyen katılma isteği"');
    expect(html).toContain('title="2 bekleyen katılma isteği"');
    const plain = renderToStaticMarkup(<NavRow icon={null} label="Ayarlar" badge={0} />);
    expect(plain).not.toContain('aria-label');
    expect(plain).not.toContain('title=');
  });

  it('openSettings("people", "requests") asks Kişiler for Katılma istekleri; a plain open asks nothing', () => {
    openSettings('people', 'requests');
    expect(peopleTabRequest()).toEqual({ tab: 'requests' });
    openSettings('account');
    expect(peopleTabRequest()).toBeNull();
    openSettings(null);
  });
});
