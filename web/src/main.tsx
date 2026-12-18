import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { createMockEngine } from './ui/mock-engine';
import './styles.css';

// The one line to swap at integration:  import { createEngine } from './engine';  const engine = createEngine();
const engine = createMockEngine();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App engine={engine} />
  </StrictMode>,
);
