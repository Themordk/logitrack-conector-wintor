import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import type { AvisoDados } from '@/components/Aviso';
import { Quadro } from '@/components/Quadro';
import { SectionCard, StatusPill, toneDot } from '@/components/ds';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { conector, type FiltroDocumentos } from '@/lib/conector';
import { horaOuData, nomeRegistro, numero } from '@/lib/formato';
import type { DetalheDocumento, GrupoPendencias, RespostaDocumentos } from '@/lib/tipos';
import { cn } from '@/lib/utils';
import { CartaoGrupo } from './Pendencias';

const PAGINA = 50;
export const FILTRO_INICIAL: FiltroDocumentos = { busca: '', tipo: '', grupo: '', limite: PAGINA };

const selecao = 'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** Busca pelo número do pedido, da requisição ou da nota. O filtro fica com o App: volta igual do detalhe. */
export function Documentos({ filtro, aoFiltrar, aoAbrir, movimentosAtivos }: {
  filtro: FiltroDocumentos; aoFiltrar: (f: FiltroDocumentos) => void; aoAbrir: (d: { entidade: string; chave: string }) => void; movimentosAtivos: boolean;
}) {
  const [r, setR] = useState<RespostaDocumentos | null>(null);
  const vez = useRef(0);
  const carregar = useCallback(() => {
    const n = ++vez.current;
    conector.documentos(filtro).then((x) => { if (n === vez.current) setR(x); }).catch((e: unknown) => { if (n === vez.current) setR({ ok: false, mensagem: String(e) }); });
  }, [filtro]);
  useEffect(() => {
    const espera = window.setTimeout(carregar, 200); // enquanto digita, não consulta a cada letra
    const id = window.setInterval(() => { if (!document.hidden) carregar(); }, 5_000);
    return () => { window.clearTimeout(espera); window.clearInterval(id); };
  }, [carregar]);

  const mudar = (v: Partial<FiltroDocumentos>) => aoFiltrar({ ...filtro, limite: PAGINA, ...v });
  const filtrando = !!(filtro.busca || filtro.tipo || filtro.grupo);
  const docs = r?.documentos ?? [];
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="relative w-72">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Input className="h-9 pl-9" aria-label="Buscar documento" placeholder="Número do pedido ou da nota" value={filtro.busca} onChange={(e) => mudar({ busca: e.target.value })} spellCheck={false} />
        </div>
        <select className={selecao} aria-label="Tipo" value={filtro.tipo} onChange={(e) => mudar({ tipo: e.target.value })}>
          <option value="">Todos os tipos</option><option value="PED">Pedidos</option><option value="REQ">Requisições</option><option value="NFE">Notas de entrada</option>
        </select>
        <select className={selecao} aria-label="Situação" value={filtro.grupo} onChange={(e) => mudar({ grupo: e.target.value as FiltroDocumentos['grupo'] })}>
          <option value="">Todas as situações</option><option value="atencao">Precisam de atenção</option><option value="andamento">Em andamento</option><option value="conferido">Conferidos no WMS</option><option value="cancelado">Cancelados</option>
        </select>
        {filtrando && <Button size="sm" variant="ghost" onClick={() => aoFiltrar(FILTRO_INICIAL)}>Limpar</Button>}
      </div>

      {r && !r.ok ? <Quadro tom="danger" titulo="Não foi possível ler os documentos" texto={r.mensagem ?? ''} /> : (
        <SectionCard flush>
          <table className="w-full text-body-sm">
            <thead>
              <tr className="border-b border-border text-left text-caption text-muted-foreground">
                <th className="px-4 py-2 font-medium">Documento</th><th className="px-4 py-2 font-medium">Cliente ou fornecedor</th><th className="px-4 py-2 text-right font-medium">Itens</th>
                <th className="px-4 py-2 font-medium">Situação</th><th className="px-4 py-2 text-right font-medium">Atualizado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {!r && [0, 1, 2, 3, 4].map((i) => <tr key={i} aria-hidden="true"><td colSpan={5} className="px-4 py-2"><div className="h-6 rounded-md bg-muted" /></td></tr>)}
              {docs.map((d) => (
                <tr key={`${d.entidade}${d.chave}`} className="cursor-pointer transition-colors hover:bg-muted/50" onClick={() => aoAbrir(d)}>
                  <td className="px-4 py-2">
                    <button type="button" className="font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={(e) => { e.stopPropagation(); aoAbrir(d); }}>{nomeRegistro(d.chave, d.numero)}</button>
                  </td>
                  <td className="px-4 py-2 text-muted-foreground">{d.parceiro ? nomeRegistro(d.parceiro) : '—'}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-foreground">{d.itens === null ? '—' : numero(d.itens)}</td>
                  <td className="px-4 py-2"><StatusPill tone={d.situacao.tom}>{d.situacao.rotulo}</StatusPill></td>
                  <td className="px-4 py-2 text-right tabular-nums text-muted-foreground">{horaOuData(d.atualizadoEm)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {r?.ok && docs.length === 0 && (
            <p className="px-4 py-6 text-body-sm text-muted-foreground">
              {filtrando ? 'Nenhum documento com este filtro. O conector mostra o que já leu do Winthor.'
                : movimentosAtivos ? 'Os documentos aparecem aqui quando o conector lê os primeiros pedidos ou notas do Winthor.'
                : 'Pedidos e notas estão desligados. Ligue em Configurações, no passo O que enviar.'}
            </p>
          )}
          {r?.ok && docs.length > 0 && (
            <div className="flex items-center justify-between border-t border-border px-4 py-2">
              <p className="text-caption tabular-nums text-muted-foreground">{numero(docs.length)} de {numero(r.total)}{r.cortado ? ' mais recentes. Para um mais antigo, busque pelo número.' : ''}</p>
              {docs.length < (r.total ?? 0) && filtro.limite < 500 && <Button size="sm" variant="ghost" onClick={() => aoFiltrar({ ...filtro, limite: Math.min(500, filtro.limite + PAGINA) })}>Mostrar mais</Button>}
            </div>
          )}
        </SectionCard>
      )}
    </div>
  );
}

/** Um documento: o que precisa de alguém, a linha do tempo e os itens enviados. */
export function Detalhe({ alvo, voltarPara, avisar, aoVoltar, aoAtualizar }: {
  alvo: { entidade: string; chave: string }; voltarPara: string; avisar: (a: AvisoDados) => void; aoVoltar: () => void; aoAtualizar: () => void;
}) {
  const [d, setD] = useState<DetalheDocumento | null>(null);
  const [pend, setPend] = useState<GrupoPendencias[]>([]);
  const [erro, setErro] = useState<string | null>(null);
  const carregar = useCallback(() => {
    conector.documento(alvo.entidade, alvo.chave)
      .then((r) => { if (r.ok && r.documento) { setD(r.documento); setPend(r.pendencias ?? []); setErro(null); } else setErro(r.mensagem ?? 'O serviço não respondeu.'); })
      .catch((e: unknown) => setErro(String(e)));
  }, [alvo.entidade, alvo.chave]);
  useEffect(() => {
    carregar();
    const id = window.setInterval(() => { if (!document.hidden) carregar(); }, 5_000);
    return () => window.clearInterval(id);
  }, [carregar]);

  const comLinha = d?.itensDetalhe.some((i) => i.linha) ?? false;
  return (
    <div className="space-y-4">
      <div>
        <Button size="sm" variant="ghost" className="-ml-3" onClick={aoVoltar}><ArrowLeft aria-hidden="true" />{voltarPara}</Button>
        <div className="mt-1 flex items-center gap-3">
          <h2 className="selecionavel text-heading text-foreground">{nomeRegistro(alvo.chave, d?.numero)}</h2>
          {d && <StatusPill tone={d.situacao.tom}>{d.situacao.rotulo}</StatusPill>}
        </div>
        {d && <p className="selecionavel mt-1 text-body-sm text-muted-foreground">{[d.parceiro && nomeRegistro(d.parceiro), d.itens !== null && `${numero(d.itens)} ${d.itens === 1 ? 'item' : 'itens'}`, d.entidade === 'documento_entrada' && `transação ${d.chave.split('-').pop()}`].filter(Boolean).join(' · ')}</p>}
      </div>
      {erro && <Quadro tom="danger" titulo="Não foi possível abrir o documento" texto={erro} />}
      {!d && !erro && <div className="h-64 rounded-lg bg-muted" aria-busy="true" aria-label="Carregando" />}
      {pend.map((g) => <CartaoGrupo key={g.codigo} g={g} avisar={avisar} aoMudar={() => { carregar(); aoAtualizar(); }} />)}
      {d && (
        <div className="grid grid-cols-[1fr_20rem] items-start gap-4">
          <SectionCard title="O que aconteceu">
            <ol>
              {d.eventos.map((e, i) => (
                <li key={i} className="grid grid-cols-[5.5rem_1rem_1fr] gap-x-2">
                  <time className="text-right text-caption leading-5 tabular-nums text-muted-foreground">{horaOuData(e.em)}</time>
                  <span className="flex flex-col items-center" aria-hidden="true">
                    <span className={cn('mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full', toneDot[e.tom])} />
                    {i < d.eventos.length - 1 && <span className="mt-1 w-px flex-1 bg-border" />}
                  </span>
                  <div className="pb-4">
                    <p className="text-body-sm font-medium text-foreground">{e.titulo}</p>
                    {e.detalhe && <p className="selecionavel mt-0.5 break-words text-body-sm text-muted-foreground">{e.detalhe}</p>}
                  </div>
                </li>
              ))}
            </ol>
          </SectionCard>
          <SectionCard title="Itens" flush>
            {d.itensDetalhe.length === 0 ? <p className="px-4 py-3 text-body-sm text-muted-foreground">O conteúdo não está mais neste computador.</p> : (
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-body-sm">
                  <thead className="sticky top-0 bg-card"><tr className="border-b border-border text-left text-caption text-muted-foreground"><th className="px-4 py-2 font-medium">Produto</th>{comLinha && <th className="px-2 py-2 text-right font-medium">Linha</th>}<th className="px-4 py-2 text-right font-medium">Quantidade</th></tr></thead>
                  <tbody className="divide-y divide-border">
                    {d.itensDetalhe.slice(0, 500).map((i, k) => (
                      <tr key={k}><td className="selecionavel px-4 py-2 font-mono text-foreground">{i.produto.replace(/^WTH-PROD-/, '')}</td>{comLinha && <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">{i.linha}</td>}<td className="px-4 py-2 text-right tabular-nums text-foreground">{i.quantidade.toLocaleString('pt-BR')}</td></tr>
                    ))}
                  </tbody>
                </table>
                {d.itensDetalhe.length > 500 && <p className="border-t border-border px-4 py-2 text-caption text-muted-foreground">Primeiros 500 de {numero(d.itensDetalhe.length)} itens.</p>}
              </div>
            )}
          </SectionCard>
        </div>
      )}
    </div>
  );
}
