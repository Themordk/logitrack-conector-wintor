import { useCallback, useEffect, useState } from 'react';
import { Aviso, type AvisoDados } from '@/components/Aviso';
import { conector } from '@/lib/conector';
import type { StatusGeral } from '@/lib/tipos';
import { Assistente } from '@/telas/Assistente';
import { Painel } from '@/telas/Painel';
import { TelaServico } from '@/telas/TelaServico';

export default function App() {
  const [status, setStatus] = useState<StatusGeral | null>(null);
  const [configurando, setConfigurando] = useState(false);
  const [subindoAte, setSubindoAte] = useState(0);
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
  const fase = c?.fase;
  // Depois de salvar, o serviço leva alguns segundos para subir com a configuração nova.
  const subindo = fase !== 'rodando' && Date.now() < subindoAte;
  // Uma vez aberto, o assistente só fecha por quem está usando: o serviço reiniciando não apaga o que foi digitado.
  if (!configurando && !subindo && (fase === 'aguardando_configuracao' || fase === 'erro')) setConfigurando(true);
  return (
    <>
      {configurando ? (
        <Assistente
          status={status} avisar={setAviso}
          aoSalvar={() => { setSubindoAte(Date.now() + 15_000); setConfigurando(false); atualizar(); }}
          aoFechar={fase === 'rodando' ? () => setConfigurando(false) : undefined}
        />
      ) : !c || fase !== 'rodando' ? <TelaServico status={status} aoAtualizar={atualizar} />
        : <Painel status={status} avisar={setAviso} aoAtualizar={atualizar} aoConfigurar={() => setConfigurando(true)} />}
      <Aviso aviso={aviso} aoFechar={fecharAviso} />
    </>
  );
}
