/** Textos e formatos das telas (português do Brasil, caixa de frase). */
import type { Rotina, StatusConector } from './tipos';
import type { Tone } from '@/components/ds';

/** "14:05" se for hoje; "19/12 14:05" se for outro dia. */
export function horaOuData(ts: number | null | undefined, agora = new Date()): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const hora = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === agora.toDateString()) return hora;
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hora}`;
}

/** 90000 -> "90 s"; 900000 -> "15 min"; 7200000 -> "2 h". */
export function intervalo(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120 || s % 60 !== 0) return `${s} s`;
  const min = s / 60;
  return min >= 60 && min % 60 === 0 ? `${min / 60} h` : `${min} min`;
}

export function duracao(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 950) return 'menos de 1 s';
  return ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

export const dataCurta = (ts: number): string => new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });

/** Quantidade de estoque: até 3 casas, sem o -0 de conta com decimal. */
export const quantidade = (n: number | null): string => (n === null ? '—' : (Math.round(n * 1000) / 1000 || 0).toLocaleString('pt-BR', { maximumFractionDigits: 3 }));

/** Leitura que ocupa mais da metade do intervalo pesa no banco do Winthor. */
export const lenta = (duracaoMs: number | null | undefined, intervaloMs: number): boolean => (duracaoMs ?? 0) > intervaloMs / 2;

/** Quando a rotina roda, para a tabela do painel. */
export const quando = (r: Pick<Rotina, 'horario' | 'intervaloMs'>): string => (r.horario ? `todo dia às ${r.horario}` : `a cada ${intervalo(r.intervaloMs)}`);

export const numero = (n: number | undefined): string => (n ?? 0).toLocaleString('pt-BR');

export function situacaoRotina(r: Rotina, oracleConectado: boolean): { tom: Tone; rotulo: string } {
  if (r.pausada) return { tom: 'warning', rotulo: 'Pausada' };
  if (r.rodando) return { tom: 'info', rotulo: 'Lendo' };
  if (r.erro) return { tom: 'danger', rotulo: 'Com erro' };
  if (!oracleConectado) return { tom: 'warning', rotulo: 'Esperando o banco' };
  if (r.ultimaOkEm === null && r.horario) return { tom: 'neutral', rotulo: 'Programada' };
  if (r.ultimaOkEm === null) return { tom: 'warning', rotulo: 'Aguardando' };
  return { tom: 'success', rotulo: 'Em dia' };
}

/** Ambiente sempre visível: ninguém pode confundir teste com produção. */
export function ambiente(c: Pick<StatusConector, 'ambiente' | 'modo'>): { tom: Tone; rotulo: string } | null {
  if (c.modo === 'simulacao') return { tom: 'warning', rotulo: 'Simulação' };
  if (c.ambiente === 'producao') return { tom: 'neutral', rotulo: 'Produção' };
  if (c.ambiente === 'homologacao') return { tom: 'info', rotulo: 'Homologação' };
  return null;
}

const NOMES: Record<string, string> = {
  PED: 'Pedido', REQ: 'Requisição', NFE: 'Nota', NFS: 'Nota de saída', PROD: 'Produto', CLI: 'Cliente', FORN: 'Fornecedor', ROTA: 'Rota', GRP: 'Grupo', TS: 'Tipo de saída', TE: 'Tipo de entrada',
};

/** "WTH-PED-123" -> "Pedido 123". A nota usa o número dela; sem ele, o da transação. */
export function nomeRegistro(chave: string, numero?: string | null): string {
  if (chave === 'WTH-INTERNO') return 'A própria filial';
  const m = /^WTH-([A-Z]+)-(.+)$/.exec(chave);
  const nome = m && NOMES[m[1]!];
  if (!nome) return chave;
  if (m[1]!.startsWith('NF') && !numero) return `${nome} da transação ${m[2]}`;
  return `${nome} ${numero ?? m[2]}`;
}

export const QUEM_RESOLVE: Record<string, string> = {
  cadastro_cliente: 'Quem cuida do Winthor',
  supervisor: 'Supervisor do depósito',
  ti_cliente: 'TI da empresa',
  suporte_logitrack: 'Suporte LogiTrack',
};
