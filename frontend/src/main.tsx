import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { i18nReady } from '@/i18n';
import { AppProviders } from '@/app/AppProviders';
import { createAppRouter } from '@/app/router';
import '@/app/global.css';

const router = createAppRouter();
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');

// The first language is in before anything is drawn, so a stored choice never shows the default
// for a frame.
void i18nReady
  .catch(() => undefined)
  .then(() => {
    createRoot(container).render(
      <StrictMode>
        <AppProviders>
          <RouterProvider router={router} />
        </AppProviders>
      </StrictMode>,
    );
  });
