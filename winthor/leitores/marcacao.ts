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
import { BloqueioPosProcessamento, type PosProcessador } from '../../motor/envio/despachante.js';
import { conferirNoWms, DivergenciaWms, type DocumentoConferido } from '../../motor/envio/conferencia.js';
import type { Transporte } from '../../motor/envio/transporte.js';
import type { Fila, Mensagem } from '../../motor/fila/fila.js';
import type { Logger } from '../../motor/log.js';
import type { EstadoPedidoWinthor, FonteDados } from '../oracle/fonte.js';
import { diferencasItens, origemDoCodigo, quantidadesPorProduto } from './mapa-movimentos.js';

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

/**
 * Depois que o LogiTrack aceita um documento: lê de volta e confere (todo documento) e, se for
 * pedido de venda, marca no Winthor.
 */
export function criarPosDocumento(op: OpcoesMarcador): PosProcessador {
  return async (m: Mensagem) => {
    if (m.operacao !== 'upsert') return;
    const o = origemDoCodigo(m.codigo_erp);
    if (!o) return;
    const pedido = o.origem === 'PED';

    if (op.cfg.modo === 'simulacao') {
      op.log.info('conferencia.simulacao', { chave: m.chave, mensagem: 'Simulação: nada é conferido no WMS nem gravado no Winthor.' });
      return;
    }

    // Provas 1 e 2: o WMS aceitou o documento inteiro e tem os mesmos itens.
    let conferido: DocumentoConferido;
    try {
      conferido = await conferirNoWms({ fila: op.fila, transporte: op.transporte, timeoutMs: op.timeoutMs }, m);
    } catch (e) {
      if (!(e instanceof DivergenciaWms)) throw e;
      if (pedido) bloquear(m.chave, e.message);
      throw new BloqueioPosProcessamento(`Documento diferente no WMS: ${e.message}`, {
        codigo: 'DOCUMENTO_DIVERGENTE_NO_WMS',
        mensagem: `${m.chave}: ${e.message}. Conferir no WMS e no Winthor; depois "conector marcacoes --reavaliar ${m.chave}".`,
      });
    }
    op.fila.marcarConferido(m.id);
    op.fila.resolverPendencia(m.entidade, m.chave, 'DOCUMENTO_DIVERGENTE_NO_WMS');
    op.log.info('conferencia.ok', { entidade: m.entidade, chave: m.chave, itens: conferido.itens.size, ...(conferido.parcial ? { parcial: true, gravados: m.itens_gravados } : {}) });

    // Nota e requisição não têm campo de marcação no Winthor: o controle fica na fila local.
    if (!pedido) return;
    if (!op.cfg.movimentos.marcarPedidos) {
      op.log.warn('marcacao.desligada', { chave: m.chave, mensagem: 'movimentos.marcarPedidos = false: pedido aceito pelo WMS e NÃO marcado no Winthor.' });
      return;
    }
    if (conferido.parcial) bloquear(m.chave, 'o WMS só mostra os primeiros 1.000 itens deste pedido; não há certeza de todos');
    const oracle = op.oracle();
    if (!oracle) throw new Error('Oracle indisponível; marcação adiada.');
    const doWms = conferido.itens;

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
