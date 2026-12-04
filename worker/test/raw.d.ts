// Vite's `?raw` imports (a file's text): backup-report.test.ts and wrangler-staging.test.ts.
declare module '*?raw' {
  const text: string;
  export default text;
}
