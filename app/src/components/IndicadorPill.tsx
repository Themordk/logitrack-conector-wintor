import { StatusPill, type Tone } from '@/components/ds';
import type { Indicador } from '@/lib/tipos';

const TOM: Record<Indicador['nivel'], Tone> = {
  ok: 'success',
  atencao: 'warning',
  erro: 'danger',
};

/** Selo do estado geral do conector (mesma regra do ícone da bandeja). */
export function IndicadorPill({ indicador }: { indicador: Indicador }) {
  return (
    <StatusPill tone={TOM[indicador.nivel]} title={indicador.detalhe}>
      {indicador.titulo}
    </StatusPill>
  );
}
