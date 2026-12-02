import { describe, expect, it } from 'vitest';
import { fileRefs, type Block } from '../src/blocks';

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const image = (id: string, url: string, children: Block[] = []): Block => ({
  id,
  type: 'image',
  props: { backgroundColor: 'default', url, name: '', caption: '', textAlignment: 'left', showPreview: true, previewWidth: 0, alt: '', link: '' },
  children,
});
const para = (id: string, children: Block[] = []): Block => ({ id, type: 'paragraph', props: { ...COLORS }, content: [], children });
const button = (template: Block[]): Block => ({ id: 'btn', type: 'button', props: { name: 'N', icon: '', position: 'below', blocks: JSON.stringify(template) }, children: [] });

describe('fileRefs', () => {
  it('lists media URLs of nested children once each, in document order', () => {
    const blocks = [image('a', '/api/files/p/1', [image('a1', '/api/files/p/2')]), para('b', [image('b1', '/api/files/p/1'), image('b2', '/api/files/p/3')])];
    expect(fileRefs(blocks)).toEqual(['/api/files/p/1', '/api/files/p/2', '/api/files/p/3']);
  });

  it('fileRefs lists an image inside a button template', () => {
    const blocks = [image('a', '/api/files/p/1'), button([para('t', [image('ti', '/api/files/p/9')])]), image('c', '/api/files/p/9')];
    expect(fileRefs(blocks)).toEqual(['/api/files/p/1', '/api/files/p/9']);
  });

  it('skips what is not a block and a button with a bad template', () => {
    const bad = { id: 'x', type: 'button', props: { blocks: '{no' }, children: [] } as unknown as Block;
    expect(fileRefs([null, undefined, { type: 'image' }, bad, image('a', '')] as unknown as Block[])).toEqual([]);
  });
});
