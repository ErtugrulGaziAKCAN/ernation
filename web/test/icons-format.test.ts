// @vitest-environment node
// Page icon and cover values (Plan 3 Task 9): an emoji, a Lucide icon with a colour, an uploaded
// file of a page or an https address. parseIcon is what every place that draws a page icon
// reads (PageIcon); anything else it does not recognise draws the page glyph.
import { describe, expect, it } from 'vitest';
import { COVER_GRADIENT_COUNT } from '@ernation/shared';
import { COVER_GRADIENTS, coverImage, coverStyle, isCoverValue } from '../src/page/covers';
import { iconValue, parseIcon } from '../src/page/icons';

const P = '0b6f1c84-7d3a-4c1e-9a52-3f8e2d1b6c70';
const F = '9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61';

describe('parseIcon', () => {
  it('reads an emoji, flags and keycaps included', () => {
    expect(parseIcon('🌳')).toEqual({ kind: 'emoji', emoji: '🌳' });
    expect(parseIcon('❤️')).toEqual({ kind: 'emoji', emoji: '❤️' });
    expect(parseIcon('🇹🇷')).toEqual({ kind: 'emoji', emoji: '🇹🇷' });
    expect(parseIcon('1️⃣')).toEqual({ kind: 'emoji', emoji: '1️⃣' });
    expect(parseIcon('👩🏽‍💻')).toEqual({ kind: 'emoji', emoji: '👩🏽‍💻' });
  });

  it('reads a Lucide icon with its colour', () => {
    expect(parseIcon('icon:rocket:default')).toEqual({ kind: 'icon', name: 'rocket', color: 'default' });
    expect(parseIcon('icon:circle-check:blue')).toEqual({ kind: 'icon', name: 'circle-check', color: 'blue' });
    expect(parseIcon('icon:a-arrow-down:red')).toEqual({ kind: 'icon', name: 'a-arrow-down', color: 'red' });
  });

  it('reads an uploaded file as its address on this server', () => {
    expect(parseIcon(`file:${P}/${F}`)).toEqual({ kind: 'image', src: `/api/files/${P}/${F}` });
  });

  it('reads an https address', () => {
    expect(parseIcon('url:https://cdn.example.test/logo.png?v=2')).toEqual({ kind: 'image', src: 'https://cdn.example.test/logo.png?v=2' });
  });

  it('is null for nothing and for garbage', () => {
    for (const v of [
      null,
      '',
      '   ',
      'abc',
      'Proje',
      'icon:',
      'icon:rocket',
      'icon:Rocket:blue',
      'icon:rocket:teal', // not a block colour
      'icon:rocket:blue:extra',
      'icon:../x:blue',
      'file:',
      `file:${P}`,
      `file:${P}/../${F}`,
      'file:not-a-uuid/also-not',
      'url:',
      'url:http://example.test/a.png',
      'url:javascript:alert(1)',
      'url:data:image/png;base64,AAAA',
      'url:https://',
      'url:https://exa mple.test/a.png',
      'color:blue',
    ]) {
      expect(parseIcon(v), String(v)).toBeNull();
    }
  });

  it('writes the values back as parseIcon reads them', () => {
    expect(iconValue({ kind: 'icon', name: 'rocket', color: 'green' })).toBe('icon:rocket:green');
    expect(parseIcon(iconValue({ kind: 'icon', name: 'rocket', color: 'green' }))).toEqual({ kind: 'icon', name: 'rocket', color: 'green' });
  });
});

describe('covers', () => {
  it('accepts the gallery, an uploaded file and an https address', () => {
    for (const v of ['color:blue', 'gradient:3', `file:${P}/${F}`, 'url:https://images.example.test/kapak.jpg']) expect(isCoverValue(v), v).toBe(true);
    for (const v of ['color:nope', 'gradient:99', 'url:http://images.example.test/kapak.jpg', 'file:x/y', 'https://images.example.test/a.jpg', '']) {
      expect(isCoverValue(v), v).toBe(false);
    }
  });

  it('offers exactly the gradients the Worker accepts', () => {
    expect(COVER_GRADIENTS).toHaveLength(COVER_GRADIENT_COUNT);
    expect(isCoverValue(`gradient:${COVER_GRADIENT_COUNT}`)).toBe(true);
    expect(isCoverValue(`gradient:${COVER_GRADIENT_COUNT + 1}`)).toBe(false);
  });

  it('draws an image cover as an image and a gallery cover as a background', () => {
    expect(coverImage(`file:${P}/${F}`)).toBe(`/api/files/${P}/${F}`);
    expect(coverImage('url:https://images.example.test/kapak.jpg')).toBe('https://images.example.test/kapak.jpg');
    expect(coverImage('gradient:1')).toBeNull();
    expect(coverImage('url:http://images.example.test/kapak.jpg')).toBeNull();
    expect(coverStyle('color:blue')).toBe('var(--blue-bg3)');
    expect(coverStyle(`file:${P}/${F}`)).toBe('var(--gray-bg3)');
  });
});
