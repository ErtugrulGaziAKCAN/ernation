import { createCodeBlockSpec, propsToDataAttributes, wrapInBlockStructure, type PropSchema } from '@blocknote/core';
import { codeBlockOptions } from '@blocknote/code-block';
import type { Node as PMNode } from 'prosemirror-model';
import { messages } from '../../i18n';
import { knownLanguage, LANGUAGES, searchLanguages } from './languages';

// The code block (parity 2.6 "Kod bloğu"): BlockNote's `codeBlock` node, with the model's `wrap`
// and `caption` props (shared/src/blocks BLOCK_SPECS) and its default language `text`. Drawn
// here instead of BlockNote's <select>: a bar with a searchable language picker ("Dil ara…"),
// "Satırları kaydır" and "Kopyala" → "Kopyalandı", and a caption line under the code
// ("Başlık"). A language the picker does not list (any fence an AI writes, `js`) is drawn as
// its known name or plain text, and the stored value is kept until someone picks another:
// BlockNote's own select throws on it, and y-prosemirror then deletes the block.
//
// The bar and the caption sit outside the node's content: their events and DOM changes are
// not ProseMirror's (stopEvent / ignoreMutation), and a prop change updates them in place
// (update), so typing a caption keeps the focus.

type CodeProps = { language: string; wrap: boolean; caption: string };
type EditorLike = {
  isEditable: boolean;
  updateBlock: (id: string, update: { props: Partial<CodeProps> }) => unknown;
};

const COPIED_MS = 1500;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The language picker: a search field over the picker's languages, under the language button. */
function openLanguageMenu(anchor: HTMLElement, current: string, pick: (key: string) => void, onClosed: () => void): () => void {
  const m = messages().editor.code;
  const menu = el('div', 'ern-code-lang-menu');
  // A floating layer like the app's popovers (web/src/ui/layers.ts): the last one on <body>.
  menu.dataset.layer = '';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', m.language);
  const input = el('input', 'ern-code-lang-search');
  input.type = 'text';
  input.placeholder = m.searchLanguage;
  input.setAttribute('aria-label', m.searchLanguage);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'true');
  const list = el('div', 'ern-code-lang-list');
  list.setAttribute('role', 'listbox');
  list.id = `ern-code-lang-${Math.random().toString(36).slice(2)}`;
  input.setAttribute('aria-controls', list.id);
  menu.append(input, list);

  let items: { key: string; name: string }[] = [];
  let active = 0;
  const draw = () => {
    items = searchLanguages(input.value);
    active = Math.max(0, Math.min(active, items.length - 1));
    list.replaceChildren();
    if (items.length === 0) list.append(el('div', 'ern-code-lang-empty', m.noLanguage));
    items.forEach((l, i) => {
      const option = el('div', 'ern-code-lang-option', l.name);
      option.id = `${list.id}-${i}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(i === active));
      if (l.key === current) option.dataset.current = 'true';
      option.addEventListener('mousedown', (e) => e.preventDefault());
      option.addEventListener('click', () => choose(l.key));
      list.append(option);
    });
    if (items[active]) input.setAttribute('aria-activedescendant', `${list.id}-${active}`);
    else input.removeAttribute('aria-activedescendant');
    list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  };

  const place = () => {
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    const below = r.bottom + 4;
    menu.style.top = `${below + menu.offsetHeight > window.innerHeight - 8 ? Math.max(8, r.top - menu.offsetHeight - 4) : below}px`;
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('mousedown', outside, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    menu.remove();
    onClosed();
  };
  const choose = (key: string) => {
    close();
    pick(key);
  };
  const outside = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
  };

  input.addEventListener('input', () => {
    active = 0;
    draw();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) active = (active + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      draw();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const l = items[active];
      if (l) choose(l.key);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
      anchor.focus();
    } else if (e.key === 'Tab') close();
  });

  active = Math.max(0, searchLanguages('').findIndex((l) => l.key === current));
  draw();
  document.body.append(menu);
  place();
  // The current language is in view (and active) when the menu opens.
  list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  document.addEventListener('mousedown', outside, true);
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  input.focus();
  return close;
}

const extraProps = { wrap: { default: false }, caption: { default: '' } } as const satisfies PropSchema;

export function createCodeBlock() {
  const base = createCodeBlockSpec({ ...codeBlockOptions, defaultLanguage: 'text' });
  const propSchema = { ...base.config.propSchema, ...extraProps };
  return {
    ...base,
    config: { ...base.config, propSchema },
    implementation: {
      ...base.implementation,
      // Highlighting, when added, asks for a language the highlighter knows.
      meta: { ...base.implementation.meta, highlight: (block: { props: { language: string } }) => knownLanguage(String(block.props.language)) },
      render(this: { blockContentDOMAttributes?: Record<string, string>; propSchema?: PropSchema }, block: { id: string; props: CodeProps }, editorArg: unknown) {
        const editor = editorArg as EditorLike;
        const m = messages().editor.code;
        const id = block.id;
        let props: CodeProps = { ...block.props };

        const bar = el('div', 'ern-code-bar');
        bar.contentEditable = 'false';
        const langButton = el('button', 'ern-code-lang');
        langButton.type = 'button';
        langButton.setAttribute('aria-haspopup', 'dialog');
        const spacer = el('span', 'ern-code-spacer');
        const wrapButton = el('button', 'ern-code-tool ern-code-wrap', m.wrap);
        wrapButton.type = 'button';
        const copyButton = el('button', 'ern-code-tool ern-code-copy', m.copy);
        copyButton.type = 'button';
        // "Kopyalandı" is also said to screen readers (the button's own text change is not announced).
        const live = el('span', 'ern-sr-only');
        live.setAttribute('aria-live', 'polite');
        bar.append(langButton, spacer, wrapButton, copyButton, live);

        const pre = el('pre', '');
        const code = el('code', '');
        pre.append(code);

        const captionRow = el('div', 'ern-code-caption');
        captionRow.contentEditable = 'false';
        const caption = el('input', 'ern-code-caption-input');
        caption.type = 'text';
        caption.placeholder = m.caption;
        caption.setAttribute('aria-label', m.caption);
        captionRow.append(caption);

        const dom = document.createDocumentFragment();
        dom.append(bar, pre, captionRow);

        let closeMenu: (() => void) | null = null;
        let copiedTimer: ReturnType<typeof setTimeout> | undefined;

        const draw = () => {
          const shown = knownLanguage(String(props.language));
          langButton.textContent = LANGUAGES[shown]?.name ?? shown;
          langButton.setAttribute('aria-label', `${m.language}: ${langButton.textContent}`);
          wrapButton.setAttribute('aria-pressed', String(!!props.wrap));
          pre.classList.toggle('ern-code-wrapped', !!props.wrap);
          code.className = `language-${shown}`;
          code.dataset.language = shown;
          if (document.activeElement !== caption) caption.value = props.caption ?? '';
          caption.readOnly = !editor.isEditable;
          captionRow.classList.toggle('ern-code-caption-empty', !props.caption);
        };
        draw();

        // The block's id when the button is used, read from the document's element around us
        // (the id the block was drawn with is only the fallback).
        const currentId = () => wrapped.dom.closest('[data-node-type="blockContainer"]')?.getAttribute('data-id') ?? id;
        const set = (update: Partial<CodeProps>) => {
          if (editor.isEditable) editor.updateBlock(currentId(), { props: update });
        };

        langButton.addEventListener('click', () => {
          if (closeMenu) return closeMenu();
          if (!editor.isEditable) return;
          closeMenu = openLanguageMenu(
            langButton,
            String(props.language),
            (key) => set({ language: key }),
            () => (closeMenu = null),
          );
        });
        wrapButton.addEventListener('click', () => set({ wrap: !props.wrap }));
        copyButton.addEventListener('click', () => {
          const text = code.textContent ?? '';
          void navigator.clipboard?.writeText(text).then(
            () => {
              copyButton.textContent = m.copied;
              live.textContent = m.copied;
              clearTimeout(copiedTimer);
              copiedTimer = setTimeout(() => {
                copyButton.textContent = m.copy;
                live.textContent = '';
              }, COPIED_MS);
            },
            () => undefined,
          );
        });
        // Read-only follows the editor (a viewer, a locked page), checked again when the field is used.
        caption.addEventListener('focus', () => (caption.readOnly = !editor.isEditable));
        caption.addEventListener('input', () => set({ caption: caption.value }));
        caption.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === 'Escape') {
            e.preventDefault();
            caption.blur();
          }
        });

        const outside = (target: EventTarget | null) => target instanceof Node && (bar.contains(target) || captionRow.contains(target));
        const propSchemaForAttrs = propSchema;

        // Inside the block's own element (bn-block-content with its data attributes), as
        // createBlockSpec does for a render it wraps.
        const wrapped = wrapInBlockStructure({ dom, contentDOM: code }, 'codeBlock', props, this.propSchema ?? propSchema, false, this.blockContentDOMAttributes);
        return {
          ...wrapped,
          stopEvent: (e: Event) => outside(e.target),
          ignoreMutation: (mutation: { type: string; target: Node }) => mutation.type !== 'selection' ? !code.contains(mutation.target) : outside(mutation.target),
          update(node: PMNode) {
            if (node.type.name !== 'codeBlock') return false;
            props = { language: String(node.attrs.language), wrap: !!node.attrs.wrap, caption: String(node.attrs.caption ?? '') };
            draw();
            // The block's own element keeps its data-* attributes current (BlockNote sets them once).
            const root = wrapped.dom;
            if (root.dataset.contentType === 'codeBlock') {
              for (const prop of Object.keys(propSchemaForAttrs)) root.removeAttribute(`data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
              for (const [k, v] of Object.entries(propsToDataAttributes(props, propSchemaForAttrs))) root.setAttribute(k, String(v));
            }
            return true;
          },
          destroy() {
            closeMenu?.();
            clearTimeout(copiedTimer);
          },
        };
      },
    },
  } as unknown as typeof base;
}
