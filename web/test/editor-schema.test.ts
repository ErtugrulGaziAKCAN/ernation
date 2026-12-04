// @vitest-environment node
// The live editor's schema against the room's block model (shared/src/blocks). y-prosemirror
// deletes from the shared document every element it cannot build in the editor's schema, so a
// block type, inline type or prop the editor did not declare would be erased from the page as
// soon as someone with write access opened it (a subpage block, a callout written by an AI, a
// code block's caption). The schema therefore declares every type and prop with the model's
// default (Task 5 as stand-ins, Task 6 as the real blocks; PDF and bookmark stay stand-ins
// until Task 9). editor-open.test.tsx opens a page in the real editor and checks the room's
// document is left byte for byte as it was.
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { stripRefTitles, BLOCK_SPECS, BLOCK_TYPES, blocksToPmDoc, EDITOR_SCHEMA_VERSION, FRAGMENT, INLINE_SPECS, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { ALL_BLOCKS as ALL_BLOCKS_WITH_TITLES, BLOCKNOTE_DEFAULT_BLOCKS } from '../../shared/test/fixtures/all-blocks';

// A page body names pages by id only (P5b-R45): what a room's document holds is the fixture without page titles.
const ALL_BLOCKS = stripRefTitles(ALL_BLOCKS_WITH_TITLES);
import { knownLanguage } from '../src/editor/blocks/languages';
import { editorSchema } from '../src/editor/schema';

const editor = ServerBlockNoteEditor.create({ schema: editorSchema });
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe('the editor schema', () => {
  it('its nodes and marks are pinned with EDITOR_SCHEMA_VERSION (P6-R77)', () => {
    // An editor that meets a node or mark it does not know deletes it from the page for everyone. When
    // this fails because a node or mark was added or changed: raise EDITOR_SCHEMA_VERSION (shared
    // blocks/spec.ts; rooms then refuse older bundles, which reload) and pin the new lists here.
    // Version 2 also has the `comment` mark of the comments extension (editor/options.ts).
    const pm = (editor as unknown as { editor: { pmSchema: { nodes: object; marks: object } } }).editor.pmSchema;
    expect({ version: EDITOR_SCHEMA_VERSION, nodes: Object.keys(pm.nodes).sort(), marks: Object.keys(pm.marks).sort() }).toEqual({
      version: 2,
      nodes: [
        'audio', 'blockContainer', 'blockGroup', 'bookmark', 'breadcrumb', 'bulletListItem', 'button', 'callout', 'checkListItem',
        'codeBlock', 'column', 'columnList', 'database', 'divider', 'doc', 'equation', 'file', 'hardBreak', 'heading', 'image',
        'inlineEquation', 'mention', 'mermaid', 'numberedListItem', 'pageLink', 'paragraph', 'pdf', 'quote', 'subpage', 'table',
        'tableCell', 'tableHeader', 'tableParagraph', 'tableRow', 'text', 'toc', 'toggleListItem', 'video',
      ],
      marks: ['backgroundColor', 'bold', 'code', 'italic', 'link', 'strike', 'textColor', 'underline'],
    });
  });

  it('declares every block type and every prop of the room’s model, with the same defaults', () => {
    const declared = editorSchema.blockSchema as Record<string, { propSchema: Record<string, { default?: unknown }> }>;
    for (const type of BLOCK_TYPES) {
      expect(declared[type], type).toBeDefined();
      for (const [prop, value] of Object.entries(BLOCK_SPECS[type].props)) {
        const spec = declared[type]!.propSchema[prop];
        expect(spec, `${type}.${prop}`).toBeDefined();
        // BlockNote's optional typed props (previewWidth: { type: 'number' }) have no default.
        if (spec?.default !== undefined) expect(spec.default, `${type}.${prop}`).toEqual(value);
      }
    }
    const inline = editorSchema.inlineContentSchema as unknown as Record<string, { propSchema: Record<string, { default?: unknown }> }>;
    for (const [type, props] of Object.entries(INLINE_SPECS)) {
      for (const [prop, value] of Object.entries(props)) expect(inline[type]?.propSchema[prop]?.default, `${type}.${prop}`).toEqual(value);
    }
  });

  it('declares the button block: content none, props name, icon, position and blocks with the model’s defaults', () => {
    const spec = (editorSchema.blockSchema as Record<string, { content: string; propSchema: Record<string, { default?: unknown }> }>).button;
    expect(spec?.content).toBe('none');
    expect(Object.fromEntries(Object.entries(spec!.propSchema).map(([k, v]) => [k, v.default]))).toEqual({ name: '', icon: '', position: 'below', blocks: '[]' });
  });

  it('knows every node of the model', () => {
    expect(() => editor.editor.pmSchema.nodeFromJSON(blocksToPmDoc(ALL_BLOCKS))).not.toThrow();
  });

  it('reads every block, inline type and prop the room holds without losing any', () => {
    for (const blocks of [ALL_BLOCKS, BLOCKNOTE_DEFAULT_BLOCKS]) {
      const doc = new Y.Doc();
      writeBlocks(doc, blocks, 'replace');
      expect(json(editor.yXmlFragmentToBlocks(doc.getXmlFragment(FRAGMENT)))).toEqual(json(blocks));
      // Nothing was deleted from the shared document while reading it.
      expect(readBlocks(doc)).toEqual(blocks);
    }
  });

  it('keeps a code block whose language the picker does not list (an AI may write any fence)', () => {
    const code: Block = { id: 'c', type: 'codeBlock', props: { language: 'js', wrap: true, caption: 'Örnek' }, content: [{ type: 'text', text: 'let a = 1;', styles: {} }], children: [] };
    const doc = new Y.Doc();
    writeBlocks(doc, [code], 'replace');
    expect(json(editor.yXmlFragmentToBlocks(doc.getXmlFragment(FRAGMENT)))).toEqual(json([code]));
    // Drawn as the picker's name for it, or plain text.
    expect([knownLanguage('javascript'), knownLanguage('js'), knownLanguage('TS'), knownLanguage('brainfuck'), knownLanguage('')]).toEqual([
      'javascript', 'javascript', 'typescript', 'text', 'text',
    ]);
  });
});
