import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import './styles.css';
import { App } from './app';
import { createEngine } from './engine';
import { listenForNotificationClicks } from './ui/push';

const engine = createEngine();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App engine={engine} />
  </StrictMode>,
);

// Installed app updates: look for a new version whenever the app comes to the front (and hourly while open).
// The new service worker activates at once (skipWaiting + clientsClaim); when it takes control of this page we
// reload once so the new code runs. Answers are already saved per answer, so a reload loses nothing.
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller; // false on the very first visit: no reload then
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });
}
// §13 A tap on a sign-up notification while the app is open goes to that route (#/admin).
listenForNotificationClicks();
registerSW({
  immediate: true,
  onRegisteredSW(_url, registration) {
    if (!registration) return;
    const check = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) void registration.update().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', check);
    setInterval(check, 60 * 60_000);
  },
});
