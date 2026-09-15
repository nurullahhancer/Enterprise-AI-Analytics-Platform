import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';

/* Font'lar self-host: server.ts'teki CSP `font-src 'self' data:` ve
   `style-src 'self' 'unsafe-inline'` diyor, yani Google Fonts CDN'i iki
   ayri kuraldan bloklanirdi. Ayrica PWA/Capacitor paketi cevrimdisi
   calisiyor ve ucuncu taraf istegi KVKK acisindan gereksiz risk.
   Vite bu woff2'leri bundle'a dahil eder; index.css'ten once gelmeli. */
import '@fontsource-variable/ibm-plex-sans/wght.css';
import '@fontsource-variable/newsreader/wght.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';

import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
