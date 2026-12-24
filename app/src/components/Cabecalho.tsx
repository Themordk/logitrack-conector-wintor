import logo from '@/assets/logo-cabecalho.png';
import { StatusPill } from '@/components/ds';
import { IndicadorPill } from '@/components/IndicadorPill';
import { ambiente } from '@/lib/formato';
import type { StatusGeral } from '@/lib/tipos';

export function Cabecalho({ status, acoes }: { status: StatusGeral; acoes?: React.ReactNode }) {
  const c = status.conector;
  const amb = c ? ambiente(c) : null;
  return (
    <header className="flex items-center gap-4 border-b border-border px-6 py-4">
      <img src={logo} alt="CORE LogiTrack" className="h-8 w-auto" draggable={false} />
      <div className="h-8 w-px bg-border" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <h1 className="whitespace-nowrap text-heading-sm text-foreground">Conector Winthor</h1>
          <IndicadorPill indicador={status.indicador} />
          {amb && <StatusPill tone={amb.tom} dot={false}>{amb.rotulo}</StatusPill>}
        </div>
        {c?.filial && <p className="truncate text-caption text-muted-foreground">Filial {c.filial}</p>}
      </div>
      {acoes}
    </header>
  );
}

export function Rodape({ status, children }: { status: StatusGeral; children?: React.ReactNode }) {
  return (
    <footer className="flex items-center justify-between gap-4 border-t border-border px-6 py-3">
      <p className="truncate text-caption text-muted-foreground">Versão {status.versaoApp} · Computador {status.computador}</p>
      <div className="flex shrink-0 gap-2">{children}</div>
    </footer>
  );
}
