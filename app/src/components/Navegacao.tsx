import { cn } from '@/lib/utils';

export type Aba = 'painel' | 'documentos' | 'pendencias';
const ABAS: [Aba, string][] = [['painel', 'Painel'], ['documentos', 'Documentos'], ['pendencias', 'Pendências']];

export function Navegacao({ aba, aoTrocar, pendencias }: { aba: Aba; aoTrocar: (a: Aba) => void; pendencias: number }) {
  return (
    <nav aria-label="Telas" className="flex gap-6 border-b border-border px-6">
      {ABAS.map(([a, titulo]) => (
        <button
          key={a} type="button" aria-current={a === aba ? 'page' : undefined} onClick={() => aoTrocar(a)}
          className={cn('-mb-px border-b-2 py-3 text-body transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            a === aba ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}
        >
          {titulo}
          {a === 'pendencias' && pendencias > 0 && <span className="ml-2 text-body-sm font-medium tabular-nums text-warning">{pendencias.toLocaleString('pt-BR')}</span>}
        </button>
      ))}
    </nav>
  );
}
