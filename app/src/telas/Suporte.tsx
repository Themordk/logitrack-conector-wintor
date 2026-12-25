import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { AvisoDados } from '@/components/Aviso';
import { Quadro } from '@/components/Quadro';
import { SectionCard, StatusPill, type Tone } from '@/components/ds';
import { Button } from '@/components/ui/button';
import { conector } from '@/lib/conector';
import { horaOuData } from '@/lib/formato';
import type { ItemDiagnostico, RespostaAcoes, RespostaDiagnostico, StatusGeral } from '@/lib/tipos';

const SITUACAO: Record<ItemDiagnostico['situacao'], [Tone, string]> = { OK: ['success', 'Certo'], AVISO: ['warning', 'Atenção'], FALHA: ['danger', 'Com problema'] };
const PESO = { FALHA: 0, AVISO: 1, OK: 2 };

/** O que o suporte pede numa ligação: diagnóstico, versões, registros e quem mudou o quê. */
export function Suporte({ status, diagnostico, aoDiagnosticar, avisar }: {
  status: StatusGeral; diagnostico: { em: number; r: RespostaDiagnostico } | null; aoDiagnosticar: (d: { em: number; r: RespostaDiagnostico } | null) => void; avisar: (a: AvisoDados) => void;
}) {
  const c = status.conector!;
  const [ocupado, setOcupado] = useState<'diagnostico' | 'pacote' | null>(null);
  const [acoes, setAcoes] = useState<RespostaAcoes | null>(null);
  const [todas, setTodas] = useState(false);
  const carregar = useCallback(() => { conector.acoes().then(setAcoes).catch((e: unknown) => setAcoes({ ok: false, mensagem: String(e) })); }, []);
  useEffect(carregar, [carregar]);

  async function diagnosticar() {
    setOcupado('diagnostico');
    try { aoDiagnosticar({ em: Date.now(), r: await conector.diagnosticar() }); }
    catch (e) { avisar({ tom: 'danger', texto: `Não foi possível falar com o serviço. ${String(e)}` }); }
    finally { setOcupado(null); }
  }
  async function pacote() {
    setOcupado('pacote');
    try {
      const r = await conector.exportarDiagnostico();
      avisar(r.ok
        ? { tom: 'success', texto: `Pacote salvo em ${r.arquivo}. Ele não leva senha, chave nem dados de clientes.` }
        : { tom: 'danger', texto: r.mensagem ?? 'Não foi possível gerar o pacote de suporte.' });
    } finally { setOcupado(null); }
  }

  const itens = [...(diagnostico?.r.itens ?? [])].sort((a, b) => PESO[a.situacao] - PESO[b.situacao]);
  const ruins = itens.filter((i) => i.situacao !== 'OK');
  const mostrar = todas ? itens : ruins;
  return (
    <div className="space-y-6">
      <SectionCard
        flush title="Diagnóstico"
        description={ocupado === 'diagnostico' ? 'Conferindo o computador, o banco, cada view e o WMS' : !diagnostico ? 'Confere o computador, o banco, cada view e o WMS. Não altera nada.' : diagnostico.r.ok ? `Feito às ${horaOuData(diagnostico.em)}` : undefined}
        actions={<Button size="sm" onClick={diagnosticar} disabled={ocupado !== null}>{ocupado === 'diagnostico' && <Loader2 className="animate-spin" aria-hidden="true" />}{diagnostico ? 'Fazer de novo' : 'Fazer diagnóstico'}</Button>}
      >
        {ocupado === 'diagnostico' ? <div className="space-y-2 p-4" aria-busy="true">{[0, 1, 2].map((i) => <div key={i} className="h-8 rounded-md bg-muted" />)}</div>
          : diagnostico && !diagnostico.r.ok ? <p className="px-4 py-3 text-body-sm text-danger">{diagnostico.r.mensagem ?? 'O diagnóstico não terminou.'}</p>
          : diagnostico ? (
            <>
              {ruins.length === 0 && <p className="px-4 py-3 text-body-sm text-foreground">Os {itens.length} itens conferidos estão certos.</p>}
              {mostrar.length > 0 && (
                <ul className="divide-y divide-border">
                  {mostrar.map((i) => (
                    <li key={`${i.grupo}${i.item}`} className="flex items-start justify-between gap-4 px-4 py-3">
                      <div className="min-w-0">
                        <p className="text-body-sm font-medium text-foreground">{i.item} <span className="font-normal text-muted-foreground">{i.grupo}</span></p>
                        <p className="selecionavel mt-0.5 break-words text-body-sm text-muted-foreground">{i.detalhe}</p>
                      </div>
                      <StatusPill tone={SITUACAO[i.situacao][0]}>{SITUACAO[i.situacao][1]}</StatusPill>
                    </li>
                  ))}
                </ul>
              )}
              {itens.length > ruins.length && (
                <div className="border-t border-border px-4 py-2"><Button size="sm" variant="ghost" onClick={() => setTodas(!todas)}>{todas ? 'Mostrar só o que precisa de atenção' : `Mostrar também os ${itens.length - ruins.length} certos`}</Button></div>
              )}
            </>
          ) : null}
      </SectionCard>

      <div className="grid grid-cols-2 gap-4">
        <SectionCard title="Falar com o suporte">
          <p className="text-body-sm text-muted-foreground">O pacote junta registros, diagnóstico e resumo da fila num arquivo. Não leva senha, chave nem dados de clientes.</p>
          <div className="mt-4 flex gap-2">
            <Button size="sm" variant="outline" onClick={pacote} disabled={ocupado !== null}>{ocupado === 'pacote' && <Loader2 className="animate-spin" aria-hidden="true" />}Gerar pacote</Button>
            <Button size="sm" variant="outline" onClick={() => conector.abrirLogs()}>Abrir registros</Button>
          </div>
        </SectionCard>
        <SectionCard title="Este conector" flush>
          <dl className="divide-y divide-border">
            <Dado rotulo="Versão" valor={status.versaoApp === c.versao ? c.versao : `Aplicativo ${status.versaoApp}, serviço ${c.versao}`} alerta={status.versaoApp !== c.versao} />
            {c.vinculo?.versaoNova && <Dado rotulo="Versão nova" valor={`${c.vinculo.versaoNova}, para baixar no WMS em Integração ERP, aba Conector`} />}
            <Dado rotulo="Computador" valor={status.computador} />
            {c.vinculo?.ultimoSinalEm && <Dado rotulo="Sinal ao WMS" valor={horaOuData(c.vinculo.ultimoSinalEm)} />}
            <Dado rotulo="Banco" valor={c.oracle?.versao ? `Oracle ${c.oracle.versao}` : 'Sem conexão'} alerta={!c.oracle?.conectado} />
            <Dado rotulo="Cópia da fila" valor={c.ultimaCopiaEm ? horaOuData(c.ultimaCopiaEm) : 'Ainda não feita'} />
          </dl>
        </SectionCard>
      </div>

      {!acoes ? <div className="h-32 rounded-lg bg-muted" aria-busy="true" aria-label="Carregando" />
        : !acoes.ok ? <Quadro tom="danger" titulo="Não foi possível ler as últimas ações" texto={acoes.mensagem ?? ''}><Button size="sm" variant="outline" onClick={carregar}>Tentar de novo</Button></Quadro>
        : (
          <SectionCard title="Últimas ações" description="O que foi mudado ou feito à mão neste conector" flush>
            {!acoes.acoes?.length ? <p className="px-4 py-3 text-body-sm text-muted-foreground">Nenhuma ainda. Mudanças de configuração e ações nas pendências aparecem aqui.</p> : (
              <ul className="divide-y divide-border">
                {acoes.acoes.map((a, i) => (
                  <li key={i} className="flex items-start gap-4 px-4 py-3 text-body-sm">
                    <p className="w-24 shrink-0 tabular-nums text-muted-foreground">{horaOuData(a.em)}</p>
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-foreground">{a.titulo}</p>
                      {a.detalhes.map((d) => <p key={d} className="selecionavel break-words text-muted-foreground">{d}</p>)}
                    </div>
                    <p className="shrink-0 text-muted-foreground">{a.usuario}</p>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        )}
    </div>
  );
}

function Dado({ rotulo, valor, alerta }: { rotulo: string; valor: string; alerta?: boolean }) {
  return (
    <div className="flex gap-4 px-4 py-2 text-body-sm">
      <dt className="w-28 shrink-0 text-muted-foreground">{rotulo}</dt>
      <dd className={`selecionavel min-w-0 flex-1 break-words tabular-nums ${alerta ? 'text-warning' : 'text-foreground'}`}>{valor}</dd>
    </div>
  );
}
