// Dev-only preview with the mock engine (no network, no IndexedDB): `npm run dev` → http://localhost:5173/dev/mock.html
// Not part of the build (vite builds index.html only). Settings persist in localStorage 'diandian.mock.settings'.
import { createRoot } from 'react-dom/client';
import { App } from '../src/app';
import { createMockEngine } from '../src/ui/mock-engine';
import '../src/styles.css';

createRoot(document.getElementById('root')!).render(<App engine={createMockEngine()} />);
