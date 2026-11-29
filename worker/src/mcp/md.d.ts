/** Markdown files are bundled as text (wrangler.jsonc rules: Text for **\/*.md). */
declare module '*.md' {
  const text: string;
  export default text;
}
