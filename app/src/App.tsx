import { useCallback, useEffect, useRef, useState } from 'react';
import { Aviso, type AvisoDados } from '@/components/Aviso';
import { Cabecalho, Rodape } from '@/components/Cabecalho';
import { Navegacao, type Aba } from '@/components/Navegacao';
import { Button } from '@/components/ui/button';
import { conector } from '@/lib/conector';
import type { RespostaDiagnostico, StatusGeral } from '@/lib/tipos';
import { Assistente } from '@/telas/Assistente';
import { Conciliacao } from '@/telas/Conciliacao';
import { Detalhe, Documentos, FILTRO_INICIAL } from '@/telas/Documentos';
import { Painel } from '@/telas/Painel';
import { Pendencias } from '@/telas/Pendencias';
import { Suporte } from '@/telas/Suporte';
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
        : <Telas status={status} avisar={setAviso} aoAtualizar={atualizar} aoConfigurar={() => setConfigurando(true)} />}
      <Aviso aviso={aviso} aoFechar={fecharAviso} />
    </>
  );
}

/** O conector rodando: Painel, Documentos (lista e detalhe), Pendências, Conciliação e Suporte. */
function Telas({ status, avisar, aoAtualizar, aoConfigurar }: { status: StatusGeral; avisar: (a: AvisoDados) => void; aoAtualizar: () => void; aoConfigurar: () => void }) {
  const [aba, setAba] = useState<Aba>('painel');
  const [filtro, setFiltro] = useState(FILTRO_INICIAL);
  const [aberto, setAberto] = useState<{ entidade: string; chave: string; de: Aba } | null>(null);
  // Fica guardado ao trocar de tela: o diagnóstico demora.
  const [diagnostico, setDiagnostico] = useState<{ em: number; r: RespostaDiagnostico } | null>(null);
  const corpo = useRef<HTMLElement>(null);
  const fila = status.conector?.fila;
  const total = (fila?.pendencias ?? 0) + (fila?.emQuarentena ?? 0);
  const abrir = (d: { entidade: string; chave: string }) => setAberto({ entidade: d.entidade, chave: d.chave, de: aba });
  useEffect(() => { corpo.current?.scrollTo(0, 0); }, [aba, aberto]);
  const voltarPara = { painel: 'Painel', documentos: 'Documentos', pendencias: 'Pendências', conciliacao: 'Conciliação', suporte: 'Suporte' };
  return (
    <div className="flex h-full flex-col">
      <Cabecalho status={status} acoes={<Button size="sm" variant="outline" onClick={aoConfigurar}>Configurações</Button>} />
      <Navegacao aba={aberto ? 'documentos' : aba} totais={{ pendencias: total, conciliacao: status.conector?.diferencas }} aoTrocar={(a) => { setAberto(null); setAba(a); }} />
      {aba === 'painel' && !aberto ? <Painel status={status} avisar={avisar} aoAtualizar={aoAtualizar} aoVerPendencias={() => setAba('pendencias')} aoAbrir={abrir} /> : (
        <>
          <main ref={corpo} className="flex-1 overflow-auto px-6 py-6">
            {aberto ? <Detalhe alvo={aberto} voltarPara={voltarPara[aberto.de]} avisar={avisar} aoVoltar={() => setAberto(null)} aoAtualizar={aoAtualizar} />
              : aba === 'documentos' ? <Documentos filtro={filtro} aoFiltrar={setFiltro} aoAbrir={abrir} movimentosAtivos={status.conector?.movimentosAtivos ?? false} />
              : aba === 'conciliacao' ? <Conciliacao rotina={status.conector?.rotinas?.find((x) => x.nome === 'conciliacao')} oracleConectado={status.conector?.oracle?.conectado ?? false} avisar={avisar} aoAbrir={abrir} aoAtualizar={aoAtualizar} aoConfigurar={aoConfigurar} />
              : aba === 'suporte' ? <Suporte status={status} diagnostico={diagnostico} aoDiagnosticar={setDiagnostico} avisar={avisar} />
              : <Pendencias total={total} avisar={avisar} aoAbrir={abrir} aoAtualizar={aoAtualizar} />}
          </main>
          <Rodape status={status} />
        </>
      )}
    </div>
  );
}
