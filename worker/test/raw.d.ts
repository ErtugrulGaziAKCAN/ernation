// Vite's `?raw` import (a file's text), used by tests that read another test's lists (backup-report.test.ts).
declare module '*?raw' {
  const text: string;
  export default text;
}
