import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/jetbrains-mono/400.css';
import './index.css';
import App from './App';

// Sem menu de contexto do navegador (Recarregar, Inspecionar) no aplicativo.
if (import.meta.env.PROD) {
  document.addEventListener('contextmenu', (e) => {
    const alvo = e.target as HTMLElement;
    if (!alvo.closest('input, textarea, .selecionavel')) e.preventDefault();
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
