/**
 * Consultas das telas Documentos e Pendências. Só leitura.
 *
 * Nada de nome, CPF ou CNPJ: a tela mostra número, código do parceiro, produtos e quantidades.
 */
import type { Entidade } from '../contrato.js';
import type { Fila, Mensagem } from './fila.js';

export type GrupoSituacao = 'atencao' | 'andamento' | 'conferido' | 'cancelado';
export type Tom = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export interface SituacaoDocumento {
  grupo: GrupoSituacao;
  rotulo: string;
  tom: Tom;
}

export interface DocumentoLista {
  entidade: Entidade;
  chave: string;
  /** Número que a pessoa conhece (pedido, requisição ou nota); null = só a chave. */
  numero: string | null;
  parceiro: string | null;
  itens: number | null;
  situacao: SituacaoDocumento;
  atualizadoEm: number;
}

export interface EventoDocumento {
  em: number;
  titulo: string;
  detalhe?: string;
  tom: Tom;
}

export interface FiltroDocumentos {
  busca?: string;
  /** PED, REQ ou NFE. */
  tipo?: string;
  grupo?: GrupoSituacao;
  limite: number;
}

/** Documentos mais recentes avaliados quando não há busca. */
const JANELA = 5_000;

interface Linha {
  entidade: Entidade; chave: string; operacao: 'upsert' | 'cancelar' | null; estado: string | null; linhas: number | null;
  origem_msg: string | null; conferido_em: number | null; em: number; numero: string | null; parceiro: string | null; itens: number | null;
  cancelado_em: number | null; acompanhando: number | null; pendencias: number; observando: number;
}

function situacaoDe(l: Linha): SituacaoDocumento {
  if (l.pendencias > 0) return { grupo: 'atencao', rotulo: 'Precisa de atenção', tom: 'danger' };
  if (l.estado === 'QUARENTENA') return { grupo: 'atencao', rotulo: 'Recusado', tom: 'danger' };
  if (l.estado && !['ENVIADO', 'DESCARTADO'].includes(l.estado)) {
    if (l.operacao === 'cancelar') return { grupo: 'andamento', rotulo: 'Cancelando', tom: 'warning' };
    return l.cancelado_em ? { grupo: 'andamento', rotulo: 'Reenviando', tom: 'warning' } : { grupo: 'andamento', rotulo: 'Na fila', tom: 'warning' };
  }
  if (l.cancelado_em) return l.acompanhando ? { grupo: 'andamento', rotulo: 'Reenviando', tom: 'warning' } : { grupo: 'cancelado', rotulo: 'Cancelado', tom: 'neutral' };
  if (l.observando) return { grupo: 'andamento', rotulo: 'Em observação', tom: 'warning' };
  if (l.estado === 'DESCARTADO' && l.operacao === 'upsert') return { grupo: 'cancelado', rotulo: 'Não enviado', tom: 'neutral' };
  if (l.estado === 'ENVIADO' && l.conferido_em === null && l.operacao === 'upsert') return { grupo: 'andamento', rotulo: 'Conferindo', tom: 'info' };
  return { grupo: 'conferido', rotulo: 'Conferido no WMS', tom: 'success' };
}

/** `WTH-PED-123` tem o tipo no meio: vale para qualquer prefixo de ERP. */
const doTipo = (tipo: string) => `%-${tipo}-%`;

export function listarDocumentos(fila: Fila, f: FiltroDocumentos): { documentos: DocumentoLista[]; total: number; cortado: boolean } {
  const cond = [`u.entidade IN ('documento_saida', 'documento_entrada')`];
  const args: string[] = [];
  if (f.tipo && /^[A-Z]{3}$/.test(f.tipo)) { cond.push('u.chave LIKE ?'); args.push(doTipo(f.tipo)); }
  if (f.busca) {
    const b = f.busca.trim().replace(/[\\%_]/g, '\\$&');
    cond.push(`(u.chave = ? OR u.chave LIKE ? ESCAPE '\\' OR d.numero = ? OR d.numero LIKE ? ESCAPE '\\')`);
    args.push(f.busca.trim(), `%-${b}`, f.busca.trim(), `${b}-%`);
  }
  // Tudo o que o conector conhece: enviado, na fila, retido antes de entrar nela ou em observação.
  const linhas = fila.db.prepare(
    `WITH ultimas AS (
       SELECT entidade, chave, MAX(id) AS id, NULL AS em FROM mensagem WHERE entidade IN ('documento_saida', 'documento_entrada') GROUP BY entidade, chave
       UNION ALL
       SELECT entidade, chave, NULL, MAX(atualizado_em) FROM pendencia p WHERE resolvido_em IS NULL
          AND NOT EXISTS (SELECT 1 FROM mensagem m WHERE m.entidade = p.entidade AND m.chave = p.chave) GROUP BY entidade, chave
       UNION ALL
       SELECT entidade, chave, NULL, visto_em FROM observacao o
         WHERE NOT EXISTS (SELECT 1 FROM mensagem m WHERE m.entidade = o.entidade AND m.chave = o.chave)
           AND NOT EXISTS (SELECT 1 FROM pendencia p WHERE p.entidade = o.entidade AND p.chave = o.chave AND p.resolvido_em IS NULL)
       UNION ALL
       SELECT entidade, chave, NULL, COALESCE(cancelado_em, enviado_em) FROM registro r
         WHERE NOT EXISTS (SELECT 1 FROM mensagem m WHERE m.entidade = r.entidade AND m.chave = r.chave)
           AND NOT EXISTS (SELECT 1 FROM pendencia p WHERE p.entidade = r.entidade AND p.chave = r.chave AND p.resolvido_em IS NULL)
     )
     SELECT u.entidade, u.chave, m.operacao, m.estado, m.linhas, m.origem AS origem_msg, m.conferido_em, COALESCE(m.atualizado_em, u.em) AS em,
            d.numero, d.parceiro, d.itens, r.cancelado_em, (a.chave IS NOT NULL AND a.encerrado_em IS NULL) AS acompanhando,
            (SELECT COUNT(*) FROM pendencia p WHERE p.entidade = u.entidade AND p.chave = u.chave AND p.resolvido_em IS NULL) AS pendencias,
            EXISTS (SELECT 1 FROM observacao o WHERE o.entidade = u.entidade AND o.chave = u.chave) AS observando
       FROM ultimas u
       LEFT JOIN mensagem m ON m.id = u.id
       LEFT JOIN documento d ON d.entidade = u.entidade AND d.chave = u.chave
       LEFT JOIN registro r ON r.entidade = u.entidade AND r.chave = u.chave
       LEFT JOIN acompanhamento a ON a.entidade = u.entidade AND a.chave = u.chave
      WHERE ${cond.join(' AND ')}
      ORDER BY em DESC LIMIT ${JANELA + 1}`,
  ).all(...args) as unknown as Linha[];
  const todos = linhas.slice(0, JANELA).map((l): DocumentoLista => ({
    entidade: l.entidade, chave: l.chave, numero: l.numero, parceiro: l.parceiro, itens: l.itens ?? (l.linhas || null), situacao: situacaoDe(l), atualizadoEm: l.em,
  })).filter((d) => !f.grupo || d.situacao.grupo === f.grupo);
  return { documentos: todos.slice(0, f.limite), total: todos.length, cortado: linhas.length > JANELA };
}

interface ItemDetalhe { produto: string; linha: string | null; quantidade: number }

export interface DetalheDocumento extends DocumentoLista {
  eventos: EventoDocumento[];
  itensDetalhe: ItemDetalhe[];
  faturadoEm: number | null;
}

function eventosDaMensagem(m: Mensagem, erp: string): EventoDocumento[] {
  const e: EventoDocumento[] = [];
  const cancelar = m.operacao === 'cancelar';
  let motivo = '';
  if (cancelar) {
    try { motivo = String((JSON.parse(m.payload ?? '{}') as { motivo?: string }).motivo ?? ''); } catch { /* conteúdo ilegível */ }
  }
  e.push({ em: m.criado_em, titulo: cancelar ? 'Cancelamento pedido ao WMS' : `Lido no ${erp}`, detalhe: cancelar ? motivo : m.linhas ? `${m.linhas} ${m.linhas === 1 ? 'item' : 'itens'}, colocado na fila` : undefined, tom: 'neutral' });
  const falhas = m.tentativas > 1 || (m.tentativas > 0 && m.estado !== 'ENVIADO') ? `Depois de ${m.tentativas} ${m.tentativas === 1 ? 'tentativa' : 'tentativas'}` : undefined;
  switch (m.estado) {
    case 'ENVIADO':
      e.push({ em: m.enviado_em ?? m.atualizado_em, titulo: cancelar ? 'Cancelado no WMS' : 'Aceito pelo WMS', detalhe: m.aviso ?? falhas, tom: m.aviso ? 'warning' : cancelar ? 'neutral' : 'success' });
      if (m.conferido_em) e.push({ em: m.conferido_em, titulo: 'Conferido item a item no WMS', tom: 'success' });
      if (m.marcado_em) e.push({ em: m.marcado_em, titulo: `Marcado como importado no ${erp}`, tom: 'success' });
      if (m.pos_pendente === 1 && m.pos_erro) e.push({ em: m.atualizado_em, titulo: 'Conferência ainda não concluída', detalhe: m.pos_erro, tom: 'warning' });
      break;
    case 'QUARENTENA':
      e.push({ em: m.atualizado_em, titulo: cancelar ? 'O WMS recusou o cancelamento' : 'Recusado', detalhe: m.erro_mensagem ?? undefined, tom: 'danger' });
      break;
    case 'RETENTATIVA':
      e.push({ em: m.atualizado_em, titulo: 'Tentando de novo sozinho', detalhe: m.erro_mensagem ?? undefined, tom: 'warning' });
      break;
    case 'AGUARDANDO_DEP':
      e.push({ em: m.aguardando_desde ?? m.atualizado_em, titulo: 'Esperando um cadastro chegar ao WMS', tom: 'warning' });
      break;
    case 'DESCARTADO':
      e.push({ em: m.atualizado_em, titulo: cancelar ? (m.erro_codigo === 'ALTERACAO_DESFEITA' ? 'Cancelamento desfeito antes de sair' : 'O WMS não deixou cancelar') : 'Não enviado', detalhe: m.erro_mensagem ?? undefined, tom: cancelar && m.erro_codigo !== 'ALTERACAO_DESFEITA' ? 'warning' : 'neutral' });
      break;
    case 'ENVIANDO':
      e.push({ em: m.atualizado_em, titulo: 'Enviando agora', tom: 'info' });
      break;
  }
  return e;
}

function eventosDaNota(m: Mensagem, numero: string): EventoDocumento[] {
  const cancelar = m.operacao === 'cancelar';
  switch (m.estado) {
    case 'ENVIADO': return [{ em: m.enviado_em ?? m.atualizado_em, titulo: cancelar ? `Nota ${numero} cancelada no WMS` : m.status_resposta === 'updated' ? `Nota ${numero} atualizada no WMS` : `Nota ${numero} registrada no WMS`, detalhe: m.aviso ?? undefined, tom: m.aviso ? 'warning' : cancelar ? 'neutral' : 'success' }];
    case 'QUARENTENA': return [{ em: m.atualizado_em, titulo: `O WMS recusou a nota ${numero}`, detalhe: m.erro_mensagem ?? undefined, tom: 'danger' }];
    case 'DESCARTADO': return [];
    default: return [{ em: m.atualizado_em, titulo: cancelar ? `Cancelamento da nota ${numero} na fila` : `Nota ${numero} na fila`, detalhe: m.erro_mensagem ?? undefined, tom: 'warning' }];
  }
}

/** Tudo o que aconteceu com um documento, do mais novo para o mais antigo. */
export function detalharDocumento(fila: Fila, entidade: Entidade, chave: string, erp: string, emPalavras: (t: string) => string = (t) => t): DetalheDocumento | null {
  const doc = listarDocumentos(fila, { busca: chave, limite: 10 }).documentos.find((d) => d.entidade === entidade && d.chave === chave);
  if (!doc) return null;
  const mensagens = fila.mensagensDe(entidade, chave, 40);
  const eventos = mensagens.flatMap((m) => eventosDaMensagem(m, erp));
  // As notas do pedido entram na linha do tempo dele.
  for (const n of entidade === 'documento_saida' ? fila.notasDoPedido(chave) : []) {
    for (const m of fila.mensagensDe('nota_saida', n.chave, 10)) eventos.push(...eventosDaNota(m, n.numero ?? n.chave));
  }
  const pend = fila.db.prepare(`SELECT mensagem, criado_em, resolvido_em, resolvido_por, resolvido_motivo FROM pendencia WHERE entidade = ? AND chave = ?`)
    .all(entidade, chave) as { mensagem: string; criado_em: number; resolvido_em: number | null; resolvido_por: string | null; resolvido_motivo: string | null }[];
  for (const p of pend) {
    eventos.push({ em: p.criado_em, titulo: 'Pendência aberta', detalhe: p.resolvido_em ? p.mensagem : undefined, tom: p.resolvido_em ? 'neutral' : 'danger' });
    if (p.resolvido_em) {
      eventos.push({ em: p.resolvido_em, titulo: p.resolvido_por ? `Pendência resolvida por ${p.resolvido_por}` : 'Pendência resolvida sozinha', detalhe: p.resolvido_motivo ?? undefined, tom: p.resolvido_por ? 'neutral' : 'success' });
    }
  }
  const ops = fila.db.prepare(`SELECT ts, usuario FROM operacao_manual WHERE comando = 'tentar-de-novo' AND instr(filtro, ?) > 0 ORDER BY id DESC LIMIT 20`)
    .all(JSON.stringify(chave)) as { ts: number; usuario: string }[];
  for (const o of ops) eventos.push({ em: o.ts, titulo: `${o.usuario} pediu para tentar de novo`, tom: 'neutral' });
  const a = fila.db.prepare(`SELECT encerrado_em, motivo_fim FROM acompanhamento WHERE entidade = ? AND chave = ?`).get(entidade, chave) as { encerrado_em: number | null; motivo_fim: string | null } | undefined;
  const faturadoEm = a?.encerrado_em && /^faturado/.test(a.motivo_fim ?? '') ? a.encerrado_em : null;
  if (faturadoEm) eventos.push({ em: faturadoEm, titulo: `Faturado no ${erp}`, tom: 'neutral' });

  const payload = fila.ultimoConteudo(entidade, chave);
  const itens = ((payload?.itens as { produto_codigo_erp: string; codigo_item_erp?: string; quantidade: number }[]) ?? [])
    .map((i) => ({ produto: i.produto_codigo_erp, linha: i.codigo_item_erp ? (i.codigo_item_erp.split('-').pop() ?? null) : null, quantidade: Number(i.quantidade) }));
  // Mesmo instante: o que aconteceu por último fica em cima.
  return { ...doc, itensDetalhe: itens, faturadoEm, eventos: eventos.map((e, i) => ({ e, i })).sort((x, y) => y.e.em - x.e.em || y.i - x.i).map(({ e }) => (e.detalhe ? { ...e, detalhe: emPalavras(e.detalhe) } : e)) };
}

