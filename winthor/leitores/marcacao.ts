/**
 * Marcação do pedido no Winthor (LOCALIZACAOPEDIDO = 'WMS', DTWMS = SYSDATE).
 *
 * REGRA DO CLIENTE: só marca com CERTEZA de que o WMS recebeu o documento. Qualquer outra
 * situação: não marca.
 *
 * "Certeza" aqui são três provas, todas obrigatórias, nesta ordem:
 *
 *   1. Resposta do envio: o LogiTrack aceitou o documento inteiro (created, repaired,
 *      already_exists ou already_processed). "created_with_warnings" (aceite parcial) nunca
 *      chega aqui; "already_exists" de documento cancelado no WMS já foi para a quarentena.
 *
 *   2. Leitura de volta no WMS (GET /movements/documentos-saida/{codigo_erp}): o documento
 *      existe, é o original (sem id_alteracao), não está cancelado nem excluído, tem o mesmo
 *      número de pedido e EXATAMENTE os mesmos produtos e quantidades que foram enviados.
 *
 *   3. Conferência no Winthor, com o cabeçalho do pedido travado (SELECT ... FOR UPDATE):
 *      ainda está liberado (L/M), não cancelado, sem marcação, e os itens atuais são os
 *      mesmos que o WMS tem. A gravação acontece na mesma transação, e só se afetar 1 linha.
 *
 * Resultado:
 *   - tudo confere                          -> marca (commit)
 *   - falha temporária (rede, Oracle, WMS   -> não marca; tenta de novo (1 a 15 min)
 *     fora, pedido em uso no Winthor)
 *   - qualquer divergência                  -> não marca; fica BLOQUEADO com pendência
 *                                              PEDIDO_NAO_MARCADO até uma pessoa olhar
 *   - pedido cancelado no Winthor           -> não marca; o cancelamento segue para o WMS
 *   - modo simulação                        -> nunca marca
 */
import type { ConfigConector } from '../../motor/config.js';
import { ENTIDADES } from '../../motor/contrato.js';
import { BloqueioPosProcessamento, type PosProcessador } from '../../motor/envio/despachante.js';
import { ErroTransporte, type Transporte } from '../../motor/envio/transporte.js';
import type { Fila, Mensagem } from '../../motor/fila/fila.js';
import type { Logger } from '../../motor/log.js';
import type { EstadoPedidoWinthor, FonteDados } from '../oracle/fonte.js';
import { randomUUID } from 'node:crypto';
import { diferencasItens, origemDoCodigo, quantidadesPorProduto } from './mapa-movimentos.js';

/** Respostas do envio que significam "o WMS tem o documento inteiro". */
export const STATUS_ACEITE_COMPLETO = new Set(['created', 'repaired', 'already_exists', 'already_processed']);
/** Status do documento no WMS que impedem a marcação (8 cancelando, 9 cancelado, 99 excluído). */
const STATUS_WMS_INATIVO = new Set([8, 9, 99]);

export interface OpcoesMarcador {
  fila: Fila;
  transporte: Transporte;
  oracle: () => FonteDados | null;
  log: Logger;
  cfg: Pick<ConfigConector, 'modo' | 'movimentos'>;
  timeoutMs?: number;
}

function bloquear(chave: string, motivo: string): never {
  throw new BloqueioPosProcessamento(`Pedido não marcado no Winthor: ${motivo}`, {
    codigo: 'PEDIDO_NAO_MARCADO',
    mensagem: `${chave} NÃO foi marcado no Winthor (LOCALIZACAOPEDIDO continua vazio): ${motivo}. Conferir no WMS e no Winthor; depois "conector marcacoes --reavaliar ${chave}".`,
  });
}

/** Produto -> quantidade do que foi ENVIADO (payload da mensagem). */
function itensEnviados(m: Mensagem): Map<string, number> {
  const p = JSON.parse(m.payload ?? '{}') as { itens?: { produto_codigo_erp: string; quantidade: number }[] };
  return quantidadesPorProduto((p.itens ?? []).map((i) => ({ produto: String(i.produto_codigo_erp), quantidade: Number(i.quantidade) })));
}

/** Prova 2: lê o documento no WMS e compara com o que foi enviado. Devolve os itens do WMS. */
async function conferirNoWms(op: OpcoesMarcador, m: Mensagem, numeroPedido: number): Promise<Map<string, number>> {
  const caminho = `${ENTIDADES.documento_saida.caminho}/${encodeURIComponent(m.codigo_erp)}`;
  let resp;
  try {
    resp = await op.transporte.enviar({ metodo: 'GET', caminho, cabecalhos: { 'x-request-id': randomUUID() }, timeoutMs: op.timeoutMs });
  } catch (e) {
    throw new Error(`WMS indisponível para conferência (${e instanceof ErroTransporte ? e.tipo : 'erro'}): ${(e as Error).message}`);
  }
  if (resp.status === 429 || resp.status >= 500 || resp.status === 408) throw new Error(`WMS indisponível para conferência (HTTP ${resp.status}).`);
  if (resp.status === 401) throw new Error('API Key recusada na conferência (HTTP 401).');
  if (resp.status === 404) bloquear(m.chave, 'o WMS não encontrou o pedido na leitura de conferência');
  if (resp.status !== 200 || resp.corpo?.success !== true || !resp.corpo?.data || typeof resp.corpo.data !== 'object') {
    bloquear(m.chave, `resposta inesperada do WMS na conferência (HTTP ${resp.status})`);
  }
  const d = resp.corpo.data as Record<string, any>;
  if (String(d.codigo_erp ?? '') !== m.codigo_erp) bloquear(m.chave, `o WMS devolveu outro documento (${String(d.codigo_erp)})`);
  if (d.id_alteracao !== null && d.id_alteracao !== undefined) bloquear(m.chave, `o WMS devolveu uma alteração (${String(d.id_alteracao)}) em vez do original`);
  if (m.id_logitrack && String(d.id ?? '') !== m.id_logitrack) bloquear(m.chave, 'o documento no WMS não é o mesmo que foi aceito no envio');
  const status = Number(d.status);
  if (!Number.isFinite(status)) bloquear(m.chave, 'o WMS não informou o status do documento');
  if (STATUS_WMS_INATIVO.has(status)) bloquear(m.chave, `o pedido está ${status === 99 ? 'excluído' : 'cancelado'} no WMS (status ${status})`);
  if (Number(d.numero_pedido) !== numeroPedido) bloquear(m.chave, `número do pedido diferente no WMS (${String(d.numero_pedido)})`);

  const linhas = Array.isArray(d.documento_saida_item) ? (d.documento_saida_item as Record<string, unknown>[]) : null;
  if (!linhas || linhas.length === 0) bloquear(m.chave, 'o WMS devolveu o pedido sem itens');
  if (linhas.some((l) => !l.codigo_erp_produto)) bloquear(m.chave, 'item no WMS sem código do produto; não é possível conferir');
  const doWms = quantidadesPorProduto(linhas.map((l) => ({ produto: String(l.codigo_erp_produto), quantidade: Number(l.quantidade) })));
  const dif = diferencasItens(itensEnviados(m), doWms, { esperado: 'enviado', encontrado: 'WMS' });
  if (dif.length) bloquear(m.chave, `itens no WMS diferentes do enviado (${dif.slice(0, 10).join('; ')})`);
  return doWms;
}

export function criarMarcadorPedido(op: OpcoesMarcador): PosProcessador {
  return async (m: Mensagem) => {
    if (m.entidade !== 'documento_saida' || m.operacao !== 'upsert') return;
    const o = origemDoCodigo(m.codigo_erp);
    // Requisição não tem campo de marcação no Winthor: o controle fica na fila local.
    if (!o || o.origem !== 'PED') return;

    if (op.cfg.modo === 'simulacao') {
      op.log.info('marcacao.simulacao', { chave: m.chave, mensagem: 'Simulação: nada é gravado no Winthor.' });
      return;
    }
    if (!op.cfg.movimentos.marcarPedidos) {
      op.log.warn('marcacao.desligada', { chave: m.chave, mensagem: 'movimentos.marcarPedidos = false: pedido aceito pelo WMS e NÃO marcado no Winthor.' });
      return;
    }

    // Prova 1: resposta do envio.
    if (!STATUS_ACEITE_COMPLETO.has(String(m.status_resposta ?? ''))) {
      bloquear(m.chave, `resposta do envio "${String(m.status_resposta)}" não garante o documento inteiro no WMS`);
    }
    const oracle = op.oracle();
    if (!oracle) throw new Error('Oracle indisponível; marcação adiada.');
    const payload = JSON.parse(m.payload ?? '{}') as { numero_pedido?: number };
    const numeroPedido = Number(payload.numero_pedido ?? o.numero);

    // Prova 2: o WMS tem o pedido ativo, com os mesmos itens.
    const doWms = await conferirNoWms(op, m, numeroPedido);

    // Prova 3: o Winthor (travado) ainda bate com o WMS; grava na mesma transação.
    let canceladoNoWinthor = false;
    const r = await oracle.marcarPedidoConferido(o.numero, (e: EstadoPedidoWinthor) => {
      if (e.dtcancel || e.posicao === 'C') {
        canceladoNoWinthor = true;
        return 'pedido cancelado no Winthor';
      }
      if (e.localizacaoPedido !== null) return `LOCALIZACAOPEDIDO já preenchido com "${e.localizacaoPedido}"`;
      if (e.posicao !== 'L' && e.posicao !== 'M') return `posição ${e.posicao ?? 'vazia'} no Winthor (só L ou M podem ser marcados)`;
      const doWinthor = quantidadesPorProduto(e.itens.map((i) => ({ produto: i.produtoCodigoErp, quantidade: i.quantidade })));
      const dif = diferencasItens(doWms, doWinthor, { esperado: 'WMS', encontrado: 'Winthor' });
      if (dif.length) return `itens do Winthor diferentes do WMS (${dif.slice(0, 10).join('; ')})`;
      return null;
    });

    switch (r.resultado) {
      case 'marcado':
        op.fila.resolverPendencia('documento_saida', m.chave, 'PEDIDO_NAO_MARCADO');
        op.log.info('marcacao.pedido_marcado', { chave: m.chave, numped: o.numero, itens: doWms.size });
        return;
      case 'ja_marcado':
        op.fila.resolverPendencia('documento_saida', m.chave, 'PEDIDO_NAO_MARCADO');
        op.log.info('marcacao.ja_marcado', { chave: m.chave, numped: o.numero });
        return;
      case 'ocupado':
        throw new Error(`${r.motivo} Nova tentativa em instantes.`);
      case 'recusado':
        if (canceladoNoWinthor) {
          op.log.info('marcacao.cancelado_no_winthor', { chave: m.chave, mensagem: 'Pedido cancelado no Winthor antes da marcação; o cancelamento segue para o WMS.' });
          return;
        }
        bloquear(m.chave, r.motivo);
    }
  };
}
