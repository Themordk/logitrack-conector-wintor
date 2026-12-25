import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { AvisoDados } from '@/components/Aviso';
import { Quadro } from '@/components/Quadro';
import { SectionCard } from '@/components/ds';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { conector } from '@/lib/conector';
import { horaOuData, nomeRegistro, numero, QUEM_RESOLVE } from '@/lib/formato';
import type { GrupoPendencias, ItemPendente, RespostaPendencias } from '@/lib/tipos';

const MOSTRAR = 5;

/** O que parou, junto pelo motivo: quem resolve, o que fazer e quais são. */
export function Pendencias({ total, avisar, aoAbrir, aoAtualizar }: {
  total: number; avisar: (a: AvisoDados) => void; aoAbrir: (i: { entidade: string; chave: string }) => void; aoAtualizar: () => void;
}) {
  const [r, setR] = useState<RespostaPendencias | null>(null);
  const carregar = useCallback(() => { conector.pendencias().then(setR).catch((e: unknown) => setR({ ok: false, mensagem: String(e) })); }, []);
  // `total` vem do estado geral, lido a cada 3 s: mudou, lê a lista de novo.
  useEffect(carregar, [carregar, total]);
  const mudou = () => { carregar(); aoAtualizar(); };

  if (!r) return <div className="space-y-4" aria-busy="true" aria-label="Carregando">{[0, 1].map((i) => <div key={i} className="h-40 rounded-lg bg-muted" />)}</div>;
  if (!r.ok) return <Quadro tom="danger" titulo="Não foi possível ler as pendências" texto={r.mensagem ?? ''}><Button size="sm" variant="outline" onClick={carregar}>Tentar de novo</Button></Quadro>;
  if (!r.grupos?.length) {
    return (
      <SectionCard>
        <p className="text-body font-medium text-foreground">Nenhuma pendência</p>
        <p className="mt-1 text-body-sm text-muted-foreground">Quando um documento ou cadastro não puder seguir, ele aparece aqui com o motivo e quem resolve.</p>
      </SectionCard>
    );
  }
  const partes: [string, GrupoPendencias[]][] = [
    ['Pedidos, requisições e notas', r.grupos.filter((g) => g.tipo === 'documento')],
    ['Cadastros', r.grupos.filter((g) => g.tipo === 'cadastro')],
  ];
  return (
    <div className="space-y-6">
      {partes.filter(([, gs]) => gs.length).map(([titulo, gs]) => (
        <section key={titulo} className="space-y-3">
          <h2 className="text-body-sm font-medium text-muted-foreground">{titulo}</h2>
          {gs.map((g) => <CartaoGrupo key={g.codigo} g={g} avisar={avisar} aoAbrir={aoAbrir} aoMudar={mudou} />)}
        </section>
      ))}
    </div>
  );
}

/** Um motivo. Também usado no detalhe do documento, sem a lista. */
export function CartaoGrupo({ g, avisar, aoAbrir, aoMudar }: {
  g: GrupoPendencias; avisar: (a: AvisoDados) => void; aoAbrir?: (i: { entidade: string; chave: string }) => void; aoMudar: () => void;
}) {
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [aberto, setAberto] = useState(false);
  const [resolvendo, setResolvendo] = useState<string | null>(null);
  const visiveis = aberto ? g.itens : g.itens.slice(0, MOSTRAR);

  async function tentar(id: string, alvo: Parameters<typeof conector.tentarDeNovo>[0]) {
    setOcupado(id);
    try {
      const r = await conector.tentarDeNovo(alvo);
      avisar({ tom: r.ok ? 'success' : 'danger', texto: r.mensagem ?? 'Não foi possível falar com o serviço.' });
      aoMudar();
    } finally {
      setOcupado(null);
    }
  }
  const sozinho = g.total === 1;
  return (
    <section className="rounded-lg border border-border bg-card">
      <header className="flex items-start justify-between gap-4 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-heading-sm text-foreground">{g.titulo}{!sozinho && <span className="ml-2 text-body-sm font-normal tabular-nums text-muted-foreground">{numero(g.total)} registros</span>}</h3>
          <p className="mt-1 text-body-sm text-foreground"><span className="font-medium">{QUEM_RESOLVE[g.quem] ?? g.quem}:</span> {g.fazer}</p>
        </div>
        {g.acao === 'tentar' && !sozinho && (
          <Button size="sm" variant="outline" className="shrink-0" disabled={ocupado !== null} onClick={() => tentar('todos', { codigo: g.codigo, tipo: g.tipo })}>
            {ocupado === 'todos' && <Loader2 className="animate-spin" aria-hidden="true" />}Tentar todos de novo
          </Button>
        )}
      </header>
      <ul className="divide-y divide-border">
        {visiveis.map((i) => (
          <li key={i.chave} className="px-4 py-3">
            <div className="flex items-start gap-4">
              <div className="min-w-0 flex-1">
                {aoAbrir && i.entidade.startsWith('documento_')
                  ? <button type="button" className="text-body font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => aoAbrir(i)}>{nomeRegistro(i.chave, i.numero)}</button>
                  : aoAbrir && <p className="text-body font-medium text-foreground">{nomeRegistro(i.chave, i.numero)}</p>}
                <p className="selecionavel mt-0.5 break-words text-body-sm text-muted-foreground">{i.motivo}</p>
              </div>
              <p className="shrink-0 pt-0.5 text-caption tabular-nums text-muted-foreground">desde {horaOuData(i.desde)}</p>
              {g.acao === 'tentar' && (
                <Button size="sm" variant="outline" className="shrink-0" disabled={ocupado !== null} onClick={() => tentar(i.chave, { entidade: i.entidade, chave: i.chave })} aria-label={`Tentar de novo: ${nomeRegistro(i.chave, i.numero)}`}>
                  {ocupado === i.chave && <Loader2 className="animate-spin" aria-hidden="true" />}Tentar de novo
                </Button>
              )}
              {g.acao === 'resolver' && resolvendo !== i.chave && <Button size="sm" variant="outline" className="shrink-0" onClick={() => setResolvendo(i.chave)}>Marcar como resolvido</Button>}
            </div>
            {resolvendo === i.chave && <FormResolver i={i} avisar={avisar} aoFechar={(ok) => { setResolvendo(null); if (ok) aoMudar(); }} />}
          </li>
        ))}
      </ul>
      {g.itens.length > MOSTRAR && !aberto && (
        <div className="border-t border-border px-4 py-2"><Button size="sm" variant="ghost" onClick={() => setAberto(true)}>Mostrar mais {numero(g.itens.length - MOSTRAR)}</Button></div>
      )}
      {aberto && g.total > g.itens.length && <p className="border-t border-border px-4 py-3 text-body-sm text-muted-foreground">Aqui estão os {numero(g.itens.length)} mais antigos de {numero(g.total)}.</p>}
    </section>
  );
}

function FormResolver({ i, avisar, aoFechar }: { i: ItemPendente; avisar: (a: AvisoDados) => void; aoFechar: (resolvido: boolean) => void }) {
  const [motivo, setMotivo] = useState('');
  const [salvando, setSalvando] = useState(false);
  async function salvar(e: React.FormEvent) {
    e.preventDefault();
    setSalvando(true);
    try {
      const r = await conector.resolverPendencia({ entidade: i.entidade, chave: i.chave, codigo: i.codigo, motivo: motivo.trim() });
      avisar({ tom: r.ok ? 'success' : 'danger', texto: r.mensagem ?? 'Não foi possível salvar.' });
      if (r.ok) aoFechar(true);
    } finally {
      setSalvando(false);
    }
  }
  return (
    <form className="mt-3 rounded-md border border-border p-3" onSubmit={salvar}>
      <label htmlFor={`motivo-${i.chave}`} className="text-body-sm font-medium text-foreground">O que foi conferido</label>
      <div className="mt-1 flex gap-2">
        <Input id={`motivo-${i.chave}`} className="h-9" autoFocus maxLength={300} value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="Exemplo: separação conferida com o romaneio" />
        <Button size="sm" variant="ghost" onClick={() => aoFechar(false)}>Cancelar</Button>
        <Button size="sm" type="submit" disabled={salvando || motivo.trim().length < 5}>{salvando && <Loader2 className="animate-spin" aria-hidden="true" />}Resolver</Button>
      </div>
      <p className="mt-1 text-caption text-muted-foreground">Fica registrado com o seu usuário do Windows, a data e a hora.</p>
    </form>
  );
}
