/** Textos e formatos das telas (português do Brasil, caixa de frase). */
import type { Pendencia, Recusado, Rotina, StatusConector } from './tipos';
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
  return ms < 950 ? 'menos de 1 s' : `${Math.round(ms / 1000)} s`;
}

export const numero = (n: number | undefined): string => (n ?? 0).toLocaleString('pt-BR');

export function situacaoRotina(r: Rotina, oracleConectado: boolean): { tom: Tone; rotulo: string } {
  if (r.pausada) return { tom: 'warning', rotulo: 'Pausada' };
  if (r.rodando) return { tom: 'info', rotulo: 'Lendo' };
  if (r.erro) return { tom: 'danger', rotulo: 'Com erro' };
  if (!oracleConectado) return { tom: 'warning', rotulo: 'Esperando o banco' };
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

/** "WTH-PED-123" -> "Pedido 123". */
export function nomeDocumento(chave: string): string {
  const m = /^WTH-(PED|REQ|NFE|PROD|CLI|FORN|ROTA|GRP)-(.+)$/.exec(chave);
  if (!m) return chave;
  const nomes: Record<string, string> = { PED: 'Pedido', REQ: 'Requisição', NFE: 'Nota (transação)', PROD: 'Produto', CLI: 'Cliente', FORN: 'Fornecedor', ROTA: 'Rota', GRP: 'Grupo' };
  return `${nomes[m[1]!]} ${m[2]}`;
}

const RESPONSAVEL: Record<string, string> = {
  cadastro_cliente: 'Cadastro no Winthor',
  supervisor: 'Supervisor do depósito',
  ti_cliente: 'TI da empresa',
  suporte_logitrack: 'Suporte LogiTrack',
};

export interface LinhaPendencia {
  id: string;
  documento: string;
  motivo: string;
  quem: string;
  desde: number;
}

/** Pendências e recusados numa lista só, do mais antigo para o mais novo. */
export function juntarPendencias(pendencias: Pendencia[], recusados: Recusado[]): LinhaPendencia[] {
  return [
    ...pendencias.map((p) => ({ id: `p-${p.chave}-${p.codigo}`, documento: nomeDocumento(p.chave), motivo: p.mensagem, quem: 'Conferir no Winthor e no WMS', desde: p.criado_em })),
    ...recusados.map((r) => ({ id: `q-${r.id}`, documento: nomeDocumento(r.chave), motivo: r.erro_mensagem ?? r.erro_codigo ?? '', quem: RESPONSAVEL[r.responsavel] ?? r.responsavel, desde: r.atualizado_em })),
  ].sort((a, b) => a.desde - b.desde);
}
