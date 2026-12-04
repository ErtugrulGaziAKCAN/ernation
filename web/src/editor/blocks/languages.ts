import { codeBlockOptions } from '@blocknote/code-block';
import { normalizeForSearch } from '@ernation/shared';

// The code block's languages (BlockNote's code-block package, with its highlighter). Kept apart
// from logic.ts so the pages and database views that use logic.ts never load the editor's code
// block package with the app's first load.

/** The languages of the code block's picker: key and display name, in the package's order. */
export const LANGUAGES = codeBlockOptions.supportedLanguages as Record<string, { name: string; aliases?: string[] }>;

/** A fence's language as the picker knows it: its key, the key one of its aliases names, else plain text. */
export function knownLanguage(language: string): string {
  if (Object.hasOwn(LANGUAGES, language)) return language;
  const lower = language.toLowerCase();
  return Object.entries(LANGUAGES).find(([key, l]) => key === lower || l.aliases?.includes(lower))?.[0] ?? 'text';
}

/** The picker's languages matching a search (name, key or alias, Turkish letters folded); all for an empty query. */
export function searchLanguages(query: string): { key: string; name: string }[] {
  const q = normalizeForSearch(query.trim());
  const all = Object.entries(LANGUAGES).map(([key, l]) => ({ key, name: l.name, aliases: l.aliases ?? [] }));
  const hits = q ? all.filter((l) => [l.name, l.key, ...l.aliases].some((s) => normalizeForSearch(s).includes(q))) : all;
  // A name that starts with the query comes first (typing "ja" puts Java before JavaScript's neighbours).
  if (q) hits.sort((a, b) => Number(!normalizeForSearch(a.name).startsWith(q)) - Number(!normalizeForSearch(b.name).startsWith(q)));
  return hits.map(({ key, name }) => ({ key, name }));
}
