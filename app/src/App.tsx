import { useCallback, useEffect, useState } from 'react';
import { Aviso, type AvisoDados } from '@/components/Aviso';
import { conector } from '@/lib/conector';
import type { StatusGeral } from '@/lib/tipos';
import { Painel } from '@/telas/Painel';
import { TelaConfigurar } from '@/telas/TelaConfigurar';
import { TelaServico } from '@/telas/TelaServico';

export default function App() {
  const [status, setStatus] = useState<StatusGeral | null>(null);
  const [aviso, setAviso] = useState<AvisoDados | null>(null);
  const fecharAviso = useCallback(() => setAviso(null), []);
  const atualizar = useCallback(() => { conector.status().then(setStatus).catch(() => undefined); }, []);

  useEffect(() => {
    atualizar();
    const id = window.setInterval(() => { if (!document.hidden) atualizar(); }, 3_000);
    return () => window.clearInterval(id);
  }, [atualizar]);

  if (!status) {
    return (
      <div className="flex h-full flex-col gap-4 px-6 py-6" aria-busy="true" aria-label="Carregando">
        <div className="h-8 w-64 rounded-md bg-muted" />
        <div className="h-24 rounded-lg bg-muted" />
        <div className="h-48 rounded-lg bg-muted" />
      </div>
    );
  }
  const c = status.conector;
  return (
    <>
      {!c || c.fase === 'iniciando' ? <TelaServico status={status} aoAtualizar={atualizar} />
        : c.fase !== 'rodando' ? <TelaConfigurar status={status} />
        : <Painel status={status} avisar={setAviso} aoAtualizar={atualizar} />}
      <Aviso aviso={aviso} aoFechar={fecharAviso} />
    </>
  );
}
