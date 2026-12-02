import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/layout.css';
import './styles/charts.css';
import './styles/figures.css';
import './styles/pages.css';
import './styles/research.css';
import './styles/rehab.css';
import './styles/motorlab.css';
import './styles/intelligence.css';
import './styles/landing.css';
import './styles/print.css';
import { App } from './app/App';

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
