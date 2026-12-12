import '@tunako/ui/styles.css';
import '@tunako/react/styles.css';
import './chat.css';
import { TunakoApp } from '@tunako/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { GuestCall } from './call-page';

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing');

// `/call/<token>` is the room link for people outside the organization: no sign-in, so it lives outside TunakoApp.
const guest = /^\/call\/([^/]+)$/.exec(window.location.pathname);

createRoot(root).render(
  <StrictMode>
    {guest ? (
      <GuestCall token={decodeURIComponent(guest[1])} />
    ) : (
      <TunakoApp>
        <App />
      </TunakoApp>
    )}
  </StrictMode>,
);
