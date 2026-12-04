// Vite's `?raw` imports (the test bundler gives a file's text): worker/test/wrangler-staging.test.ts.
declare module '*?raw' {
  const text: string;
  export default text;
}
