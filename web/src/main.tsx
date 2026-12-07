import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initLocale } from './i18n';
import { initTheme } from './theme';
import { startViewportVars } from './ui/visual-viewport';
import './theme.css';
import './app.css';

initTheme();
startViewportVars();
initLocale();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
