import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DesktopUpdateBar, updateStore } from '../src/shell/DesktopUpdateBar';
import { setLocale } from '../src/i18n';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// The desktop app's update bar (desktop/src/preload.js exposes the bridge on
// the app's own origin only). Rendered to markup: no DOM needed.

/** A stand-in for window.ernationDesktop: `emit` plays the main process pushing a state. */
function stubBridge() {
  const listeners = new Set<(s: ErnationUpdateState) => void>();
  const bridge: ErnationDesktop = {
    version: '0.1.0',
    platform: 'darwin',
    onUpdate(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    installUpdate: async () => null,
    checkUpdate: async () => null,
  };
  return { bridge, emit: (s: ErnationUpdateState) => listeners.forEach((l) => l(s)) };
}

describe('DesktopUpdateBar', () => {
  it('renders nothing without the desktop bridge (the web app in a browser)', () => {
    expect((globalThis as { window?: Window }).window?.ernationDesktop).toBeUndefined();
    expect(renderToStaticMarkup(<DesktopUpdateBar />)).toBe('');
  });

  it('renders nothing until a version is ready', () => {
    const { bridge, emit } = stubBridge();
    expect(renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />)).toBe('');
    emit({ status: 'checking' });
    expect(renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />)).toBe('');
    emit({ status: 'downloading', version: '0.2.0' });
    expect(renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />)).toBe('');
    emit({ status: 'error', message: 'Could not reach GitHub.' });
    expect(renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />)).toBe('');
  });

  it('shows the ready version with restart and later buttons, in Turkish and English', () => {
    const { bridge, emit } = stubBridge();
    emit({ status: 'ready', version: '0.2.0' }); // before the bar's store exists: not seen
    updateStore(bridge);
    emit({ status: 'ready', version: '0.2.0', notes: '- fix' });
    setLocale('tr');
    const trHtml = renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />);
    expect(trHtml).toContain(tr.desktopUpdate.ready('0.2.0'));
    expect(trHtml).toContain('Yeni sürüm hazır (v0.2.0)');
    expect(trHtml).toContain('Yeniden başlat ve güncelle');
    expect(trHtml).toContain('Sonra');
    expect(trHtml).toContain('role="status"');
    setLocale('en');
    const enHtml = renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />);
    expect(enHtml).toContain('New version ready (v0.2.0)');
    expect(enHtml).toContain(en.desktopUpdate.restart);
    expect(enHtml).toContain('Restart and update');
    expect(enHtml).toContain('Later');
    setLocale('tr');
  });

  it('shows a busy button while installing and a failure line when the install fails', () => {
    const { bridge, emit } = stubBridge();
    updateStore(bridge);
    emit({ status: 'installing', version: '0.2.0' });
    const busy = renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />);
    expect(busy).toContain(tr.desktopUpdate.installing);
    expect(busy).toContain('disabled');
    emit({ status: 'error', version: '0.2.0', message: 'The macOS package identity or version does not match.' });
    const failed = renderToStaticMarkup(<DesktopUpdateBar bridge={bridge} />);
    expect(failed).toContain(tr.desktopUpdate.failed('0.2.0'));
    expect(failed).not.toContain(tr.desktopUpdate.restart);
  });
});
