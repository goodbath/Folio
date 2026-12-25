import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

try {
  registerSW({
    immediate: true,
    onRegisterError() {
      // Service worker registration optional in restricted iframe previews
    },
  });
} catch {
  // Service worker registration optional in restricted iframe previews
}

createRoot(document.getElementById('root')!).render(<App />);
