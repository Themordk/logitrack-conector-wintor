import { useCallback, useEffect, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import type { AvisoDados } from '@/components/Aviso';
import { Quadro } from '@/components/Quadro';
import { SectionCard } from '@/components/ds';
import { Button } from '@/components/ui/button';
import { conector } from '@/lib/conector';
import { dataCurta, horaOuData, nomeRegistro, numero, quantidade, QUEM_RESOLVE } from '@/lib/formato';
import type { GrupoConciliacao, RespostaConciliacao, Rotina } from '@/lib/tipos';

const MOSTRAR = 8;

/** O que está em um sistema e não no outro, segundo a última comparação. */
export function Conciliacao({ rotina, oracleConectado, avisar, aoAbrir, aoAtualizar, aoConfigurar }: {
  rotina: Rotina | undefined; oracleConectado: boolean; avisar: (a: AvisoDados) => void; aoAbrir: (i: { entidade: string; chave: string }) => void; aoAtualizar: () => void; aoConfigurar: () => void;
}) {
  const [r, setR] = useState<RespostaConciliacao | null>(null);
  const [ocupado, setOcupado] = useState<'comparar' | 'planilha' | null>(null);
  const carregar = useCallback(() => { conector.conciliacao().then(setR).catch((e: unknown) => setR({ ok: false, mensagem: String(e) })); }, []);
  const comparando = rotina?.rodando ?? false;
  // A comparação leva alguns minutos: lê de novo quando ela começa e quando termina.
  useEffect(carregar, [carregar, comparando, rotina?.ultimaEm]);

  async function comparar() {
    setOcupado('comparar');
    try {
      const x = await conector.rodarRotina('conciliacao');
      avisar({ tom: x.ok ? 'success' : 'danger', texto: x.ok ? 'Comparação iniciada. Pode levar alguns minutos.' : x.mensagem ?? 'Não foi possível falar com o serviço.' });
      aoAtualizar();
    } finally { setOcupado(null); }
  }
  async function salvarPlanilha() {
    setOcupado('planilha');
    try {
      const x = await conector.salvarPlanilhaConciliacao();
      avisar({ tom: x.ok ? 'success' : 'danger', texto: x.ok ? `Planilha salva em ${x.arquivo}` : x.mensagem ?? 'Não foi possível salvar a planilha.' });
    } finally { setOcupado(null); }
  }

  if (!r) return <div className="space-y-4" aria-busy="true" aria-label="Carregando">{[0, 1].map((i) => <div key={i} className="h-32 rounded-lg bg-muted" />)}</div>;
  if (!r.ok) return <Quadro tom="danger" titulo="Não foi possível ler a conciliação" texto={r.mensagem ?? ''}><Button size="sm" variant="outline" onClick={carregar}>Tentar de novo</Button></Quadro>;
  if (!r.tipos?.length) {
    return (
      <SectionCard>
        <p className="text-body font-medium text-foreground">Conciliação desligada</p>
        <p className="mt-1 text-body-sm text-muted-foreground">
          {r.simulacao ? 'Na simulação nada vai ao WMS, então não há o que comparar.'
            : r.ligada ? 'Ela começa quando o envio de pedidos e notas for ligado.' : 'Ligue para comparar o Winthor com o WMS todos os dias.'}
        </p>
        {!r.simulacao && <Button size="sm" variant="outline" className="mt-3" onClick={aoConfigurar}>Configurações</Button>}
      </SectionCard>
    );
  }
  const grupos = r.grupos ?? [];
  const nunca = !r.documentos && !r.estoque;
  const comEstoque = r.tipos.includes('estoque');
  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-border bg-card">
        <header className="flex items-center justify-between gap-4 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-heading-sm text-foreground">{comparando ? 'Comparando o Winthor com o WMS' : nunca ? 'Nenhuma comparação ainda' : 'Última comparação'}</h2>
            <p className="mt-0.5 text-body-sm text-muted-foreground">Todo dia às {r.horario}. O conector só aponta, não altera nada.</p>
          </div>
          <div className="flex shrink-0 gap-2">
            {grupos.length > 0 && (
              <Button size="sm" variant="outline" onClick={salvarPlanilha} disabled={ocupado !== null}>
                {ocupado === 'planilha' ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download aria-hidden="true" />}Salvar planilha
              </Button>
            )}
            <Button size="sm" onClick={comparar} disabled={ocupado !== null || comparando || !oracleConectado}>
              {(comparando || ocupado === 'comparar') && <Loader2 className="animate-spin" aria-hidden="true" />}{comparando ? 'Comparando' : 'Comparar agora'}
            </Button>
          </div>
        </header>
        <table className="w-full text-body-sm">
          <thead>
            <tr className="border-b border-border text-left text-caption text-muted-foreground">
              <th className="px-4 py-2 font-medium">O que foi comparado</th><th className="px-4 py-2 font-medium">Quando</th>
              <th className="px-4 py-2 text-right font-medium">Conferidos</th><th className="px-4 py-2 text-right font-medium">Ainda a caminho</th><th className="px-4 py-2 text-right font-medium">Diferenças</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {r.tipos.includes('documentos') && <Linha titulo="Pedidos, requisições e notas" ajuda={r.documentos?.desde ? `desde ${dataCurta(r.documentos.desde)}` : undefined} c={r.documentos} />}
            {comEstoque ? <Linha titulo="Estoque" ajuda="produtos com saldo" c={r.estoque} semCaminho /> : (
              <tr><td className="px-4 py-2 text-foreground">Estoque</td><td colSpan={4} className="px-4 py-2 text-muted-foreground">Desligado. Ligue em Configurações depois da contagem inicial no WMS.</td></tr>
            )}
          </tbody>
        </table>
      </section>

      {rotina?.erro && !comparando && <Quadro tom="danger" titulo="A última comparação não terminou" texto={`${rotina.erro}\nO conector tenta de novo sozinho. Abaixo está o resultado anterior, se houver.`} />}

      {grupos.map((g) => (g.codigo === 'ESTOQUE_DIFERENTE' ? <CartaoEstoque key={g.codigo} g={g} /> : <CartaoDocumentos key={g.codigo} g={g} aoAbrir={aoAbrir} />))}
      {!nunca && grupos.length === 0 && (
        <SectionCard>
          <p className="text-body font-medium text-foreground">Nenhuma diferença</p>
          <p className="mt-1 text-body-sm text-muted-foreground">O que foi comparado está igual nos dois sistemas.</p>
        </SectionCard>
      )}
    </div>
  );
}

function Linha({ titulo, ajuda, c, semCaminho }: { titulo: string; ajuda?: string; c: RespostaConciliacao['documentos']; semCaminho?: boolean }) {
  return (
    <tr>
      <td className="px-4 py-2 text-foreground">{titulo}{ajuda && <span className="text-muted-foreground"> {ajuda}</span>}</td>
      <td className="px-4 py-2 tabular-nums text-muted-foreground">{c ? horaOuData(c.em) : '—'}</td>
      <td className="px-4 py-2 text-right tabular-nums text-foreground">{c ? numero(c.conferidos) : '—'}</td>
      <td className="px-4 py-2 text-right tabular-nums text-muted-foreground">{c && !semCaminho ? numero(c.aCaminho) : '—'}</td>
      <td className={`px-4 py-2 text-right font-medium tabular-nums ${c?.diferencas ? 'text-warning' : 'text-foreground'}`}>{c ? numero(c.diferencas) : '—'}</td>
    </tr>
  );
}

function Cartao({ g, aberto, aoAbrir, children }: { g: GrupoConciliacao; aberto: boolean; aoAbrir: () => void; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-card">
      <header className="border-b border-border px-4 py-3">
        <h3 className="text-heading-sm text-foreground">{g.titulo}{g.total > 1 && <span className="ml-2 text-body-sm font-normal tabular-nums text-muted-foreground">{numero(g.total)} registros</span>}</h3>
        <p className="mt-1 text-body-sm text-foreground"><span className="font-medium">{QUEM_RESOLVE[g.quem] ?? g.quem}:</span> {g.fazer}</p>
      </header>
      {children}
      {g.itens.length > MOSTRAR && !aberto && <div className="border-t border-border px-4 py-2"><Button size="sm" variant="ghost" onClick={aoAbrir}>Mostrar mais {numero(g.itens.length - MOSTRAR)}</Button></div>}
      {(aberto || g.itens.length <= MOSTRAR) && g.total > g.itens.length && <p className="border-t border-border px-4 py-3 text-body-sm text-muted-foreground">Aqui estão {numero(g.itens.length)} de {numero(g.total)}. A planilha traz todos.</p>}
    </section>
  );
}

function CartaoDocumentos({ g, aoAbrir }: { g: GrupoConciliacao; aoAbrir: (i: { entidade: string; chave: string }) => void }) {
  const [aberto, setAberto] = useState(false);
  return (
    <Cartao g={g} aberto={aberto} aoAbrir={() => setAberto(true)}>
      <ul className="divide-y divide-border">
        {(aberto ? g.itens : g.itens.slice(0, MOSTRAR)).map((i) => (
          <li key={i.chave} className="flex items-start gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              {i.conhecido
                ? <button type="button" className="text-body font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => aoAbrir(i)}>{nomeRegistro(i.chave, i.numero)}</button>
                : <p className="text-body font-medium text-foreground">{nomeRegistro(i.chave, i.numero)}</p>}
              <p className="selecionavel mt-0.5 break-words text-body-sm text-muted-foreground">{i.detalhe}</p>
            </div>
            <p className="shrink-0 pt-0.5 text-caption tabular-nums text-muted-foreground">desde {horaOuData(i.desde)}</p>
          </li>
        ))}
      </ul>
    </Cartao>
  );
}

function CartaoEstoque({ g }: { g: GrupoConciliacao }) {
  const [aberto, setAberto] = useState(false);
  return (
    <Cartao g={g} aberto={aberto} aoAbrir={() => setAberto(true)}>
      <table className="w-full text-body-sm">
        <thead>
          <tr className="border-b border-border text-left text-caption text-muted-foreground">
            <th className="px-4 py-2 font-medium">Produto</th><th className="px-4 py-2 text-right font-medium">Winthor</th><th className="px-4 py-2 text-right font-medium">WMS</th>
            <th className="px-4 py-2 text-right font-medium">Winthor menos WMS</th><th className="px-4 py-2 text-right font-medium">Desde</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {(aberto ? g.itens : g.itens.slice(0, MOSTRAR)).map((i) => {
            const dif = (i.noErp ?? 0) - (i.noWms ?? 0);
            return (
              <tr key={i.chave}>
                <td className="selecionavel px-4 py-2 text-foreground"><span className="font-mono">{i.numero ?? i.chave}</span> <span className="text-muted-foreground">{i.detalhe}</span></td>
                <td className="px-4 py-2 text-right tabular-nums text-foreground">{quantidade(i.noErp)}</td>
                <td className="px-4 py-2 text-right tabular-nums text-foreground">{quantidade(i.noWms)}</td>
                <td className="px-4 py-2 text-right font-medium tabular-nums text-foreground">{dif > 0 ? '+' : ''}{quantidade(dif)}</td>
                <td className="px-4 py-2 text-right tabular-nums text-muted-foreground">{horaOuData(i.desde)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Cartao>
  );
}
