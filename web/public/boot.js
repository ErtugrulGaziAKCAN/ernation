// Theme and language before the first paint (same rules as src/theme.ts and src/i18n/index.ts),
// so dark mode does not flash white and <html lang> is right from the start. Loaded by index.html
// as a blocking classic script; a file because the CSP (public/_headers) allows no inline script.
try {
  var t = localStorage.getItem('ern.theme');
  var d = t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = d ? 'dark' : 'light';
} catch (e) {}
try {
  var l = null;
  try { l = localStorage.getItem('ern.lang'); } catch (e) {}
  var b = (navigator.languages && navigator.languages[0]) || navigator.language || 'tr';
  document.documentElement.lang = l === 'tr' || l === 'en' ? l : /^tr/i.test(b) ? 'tr' : 'en';
} catch (e) {}
