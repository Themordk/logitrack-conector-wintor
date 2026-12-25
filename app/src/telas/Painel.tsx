import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { AvisoDados } from '@/components/Aviso';
import { Rodape } from '@/components/Cabecalho';
import { SectionCard, StatusPill, type Tone } from '@/components/ds';
import { Button } from '@/components/ui/button';
import { conector } from '@/lib/conector';
import { duracao, horaOuData, lenta, quando, nomeRegistro, numero, QUEM_RESOLVE, situacaoRotina } from '@/lib/formato';
import type { GrupoPendencias, ItemPendente, StatusConector, StatusGeral } from '@/lib/tipos';

/** Responde em poucos segundos: está funcionando? o que já foi? o que precisa de mim? */
export function Painel({ status, avisar, aoAtualizar, aoVerPendencias, aoAbrir }: {
  status: StatusGeral; avisar: (a: AvisoDados) => void; aoAtualizar: () => void; aoVerPendencias: () => void; aoAbrir: (i: { entidade: string; chave: string }) => void;
}) {
  const c = status.conector!;
  const [lendo, setLendo] = useState<string | null>(null);
  const paraOlhar = (c.fila?.pendencias ?? 0) + (c.fila?.emQuarentena ?? 0);
  const linhas = usePendencias(paraOlhar);

  async function lerAgora(nome: string) {
    setLendo(nome);
    try {
      const r = await conector.rodarRotina(nome);
      avisar({ tom: r.ok ? 'success' : 'danger', texto: r.mensagem ?? 'Não foi possível falar com o serviço.' });
      aoAtualizar();
    } finally {
      setLendo(null);
    }
  }

  return (
    <>
      <main className="flex-1 space-y-6 overflow-auto px-6 py-6">
        <div className="grid grid-cols-2 gap-4">
          <Ligacao nome="Winthor" {...situacaoOracle(c)} />
          <Ligacao nome="WMS CORE LogiTrack" {...situacaoWms(c)} />
        </div>

        <dl className="grid grid-cols-4 divide-x divide-border rounded-lg border border-border bg-card">
          <Numero rotulo="Documentos enviados hoje" valor={c.hoje?.documentos} />
          <Numero rotulo="Conferidos no WMS" valor={c.hoje?.documentosConferidos} />
          <Numero rotulo="Aguardando envio" valor={c.fila?.aguardando} detalhe={c.fila?.notasEmObservacao ? c.fila.notasEmObservacao === 1 ? 'e 1 nota em observação' : `e ${numero(c.fila.notasEmObservacao)} notas em observação` : undefined} />
          <Numero rotulo="Precisam de atenção" valor={paraOlhar} tom={paraOlhar > 0 ? 'warning' : undefined} />
        </dl>

        <SectionCard title="Precisam de atenção" flush actions={paraOlhar > 0 && <Button size="sm" variant="outline" onClick={aoVerPendencias}>Ver todas</Button>}>
          {paraOlhar === 0 ? (
            <p className="px-4 py-3 text-body-sm text-muted-foreground">Nenhuma pendência. Quando um documento não puder seguir, ele aparece aqui com o motivo.</p>
          ) : (
            <ul className="divide-y divide-border">
              {linhas.map((l) => (
                <li key={`${l.codigo}${l.chave}`} className="px-4 py-3">
                  <div className="flex items-baseline justify-between gap-4">
                    {l.entidade.startsWith('documento_')
                      ? <button type="button" className="text-body font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => aoAbrir(l)}>{nomeRegistro(l.chave, l.numero)}</button>
                      : <p className="text-body font-medium text-foreground">{nomeRegistro(l.chave, l.numero)}</p>}
                    <p className="shrink-0 text-caption tabular-nums text-muted-foreground">desde {horaOuData(l.desde)}</p>
                  </div>
                  <p className="mt-0.5 text-body-sm text-muted-foreground">{l.titulo} · {QUEM_RESOLVE[l.quem] ?? l.quem}</p>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard title="Rotinas" flush>
          <table className="w-full text-body-sm">
            <thead>
              <tr className="border-b border-border text-left text-caption text-muted-foreground">
                <th className="px-4 py-2 font-medium">Rotina</th>
                <th className="px-4 py-2 font-medium">Situação</th>
                <th className="px-4 py-2 font-medium">Última</th>
                <th className="px-4 py-2 font-medium">Quando</th>
                <th className="px-4 py-2"><span className="sr-only">Ação</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {(c.rotinas ?? []).map((r) => {
                const s = situacaoRotina(r, c.oracle?.conectado ?? false);
                return (
                  <tr key={r.nome}>
                    <td className="px-4 py-2 text-foreground">
                      {r.titulo}
                      {!r.horario && lenta(r.ultimaDuracaoMs, r.intervaloMs) && <p className="mt-0.5 max-w-md text-caption text-warning">A leitura leva mais da metade do intervalo. Aumente em Configurações.</p>}
                      {r.erro && <p className="selecionavel mt-0.5 max-w-md text-caption text-danger">{r.erro}</p>}
                    </td>
                    <td className="px-4 py-2"><StatusPill tone={s.tom}>{s.rotulo}</StatusPill></td>
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{horaOuData(r.ultimaEm)}{r.ultimaDuracaoMs !== null && ` · ${duracao(r.ultimaDuracaoMs)}`}</td>
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{quando(r)}</td>
                    <td className="px-4 py-2 text-right">
                      <Button size="sm" variant="outline" onClick={() => lerAgora(r.nome)} disabled={lendo !== null || r.rodando || !c.oracle?.conectado} aria-label={`${r.horario ? 'Rodar' : 'Ler'} agora: ${r.titulo}`}>
                        {lendo === r.nome && <Loader2 className="animate-spin" aria-hidden="true" />}
                        {r.horario ? 'Rodar agora' : 'Ler agora'}
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!c.movimentosAtivos && <p className="border-t border-border px-4 py-3 text-body-sm text-muted-foreground">Pedidos e notas estão desligados: só os cadastros são enviados.</p>}
        </SectionCard>

        {c.fuso && !c.fuso.igual && (
          <p className="text-body-sm text-warning">O fuso deste computador ({c.fuso.sistema}) é diferente do da filial ({c.fuso.fuso}). As datas dos documentos usam o da filial.</p>
        )}
        {c.mensagem && <p className="text-body-sm text-warning">{c.mensagem}</p>}
      </main>
      <Rodape status={status} />
    </>
  );
}

type LinhaPainel = ItemPendente & Pick<GrupoPendencias, 'titulo' | 'quem'>;

/** Documentos primeiro; a lista inteira fica na tela Pendências. */
function usePendencias(total: number): LinhaPainel[] {
  const [linhas, setLinhas] = useState<LinhaPainel[]>([]);
  useEffect(() => {
    if (total === 0) {
      setLinhas([]);
      return;
    }
    let vivo = true;
    void conector.pendencias().then((r) => {
      if (vivo && r.ok) setLinhas((r.grupos ?? []).flatMap((g) => g.itens.map((i) => ({ ...i, titulo: g.titulo, quem: g.quem }))).slice(0, 3));
    }).catch(() => undefined);
    return () => { vivo = false; };
  }, [total]);
  return linhas;
}

interface SituacaoLigacao { tom: Tone; rotulo: string; detalhe: string }

function situacaoOracle(c: StatusConector): SituacaoLigacao {
  if (c.oracle?.conectado) return { tom: 'success', rotulo: 'Conectado', detalhe: c.oracle.versao ? `Oracle ${c.oracle.versao}` : 'Banco respondendo' };
  if (!c.oracle?.erro) return { tom: 'warning', rotulo: 'Conectando', detalhe: 'Abrindo a conexão com o banco' };
  return { tom: 'danger', rotulo: 'Sem conexão', detalhe: `Desde ${horaOuData(c.oracle.desde)}. ${c.oracle.erro} O que já foi lido continua sendo enviado.` };
}

function situacaoWms(c: StatusConector): SituacaoLigacao {
  if (c.modo === 'simulacao') return { tom: 'warning', rotulo: 'Simulação', detalhe: 'Nada é enviado; os documentos ficam em arquivos para conferência' };
  if (c.wms?.chaveRecusada) return { tom: 'danger', rotulo: 'Chave recusada', detalhe: 'Confira a chave de API na tela Integração ERP do WMS' };
  if (c.vinculo?.situacao === 'recusado') {
    return c.vinculo.codigo === 'INSTALACAO_DESATIVADA'
      ? { tom: 'danger', rotulo: 'Desativado', detalhe: 'Este conector foi desativado na tela Integração ERP do WMS. Ele não lê nem envia. Para voltar, abra Configurações e salve de novo.' }
      : { tom: 'danger', rotulo: 'Outro computador', detalhe: `O conector desta empresa já roda ${c.vinculo.outroComputador ? `no computador ${c.vinculo.outroComputador}` : 'em outro computador'}. Este não lê nem envia. Para trocar, um administrador libera no WMS, em Integração ERP, aba Conector.` };
  }
  if (c.wms?.pausadoPorFalha) return { tom: 'danger', rotulo: 'Sem conexão', detalhe: 'Nada se perde: o envio volta sozinho' };
  return { tom: 'success', rotulo: 'Conectado', detalhe: c.hoje?.ultimoEnvioEm ? `Último envio ${horaOuData(c.hoje.ultimoEnvioEm)}` : 'Nenhum envio ainda' };
}

function Ligacao({ nome, tom, rotulo, detalhe }: { nome: string } & SituacaoLigacao) {
  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-body font-medium text-foreground">{nome}</h2>
        <StatusPill tone={tom}>{rotulo}</StatusPill>
      </div>
      <p className="selecionavel mt-1 text-body-sm text-muted-foreground">{detalhe}</p>
    </section>
  );
}

function Numero({ rotulo, valor, detalhe, tom }: { rotulo: string; valor: number | undefined; detalhe?: string; tom?: 'warning' }) {
  return (
    <div className="px-4 py-3">
      <dt className="text-caption text-muted-foreground">{rotulo}</dt>
      <dd className={`mt-1 text-heading tabular-nums ${tom === 'warning' ? 'text-warning' : 'text-foreground'}`}>{numero(valor)}</dd>
      {detalhe && <dd className="text-caption text-muted-foreground">{detalhe}</dd>}
    </div>
  );
}
