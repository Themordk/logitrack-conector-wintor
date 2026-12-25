/**
 * Nota fiscal de saída: quando o pedido é faturado, o WMS recebe número, série, chave e volumes
 * da nota, para a etiqueta e a expedição.
 *
 * Só entram notas de pedidos que este conector enviou e o WMS tem ativos.
 *
 * Nota CANCELADA no Winthor: ao saber disso, o WMS cancela o pedido e desfaz a separação, a não
 * ser que o pedido tenha outra nota autorizada. Como o pedido pode ser faturado de novo, o
 * conector só avisa o cancelamento quando ele é certo:
 *   - o pedido também está cancelado no Winthor (não aparecer na consulta não basta); ou
 *   - a nota nova do mesmo pedido já chegou ao WMS.
 * Enquanto isso, uma pendência pede para segurar a expedição. `movimentos.segurarNotaCancelada:
 * false` avisa o WMS na hora.
 */
import type { ConfigConector } from '../../motor/config.js';
import { PRIORIDADE } from '../../motor/contrato.js';
import type { Fila } from '../../motor/fila/fila.js';
import type { Logger } from '../../motor/log.js';
import type { FonteDados, Linha } from '../oracle/fonte.js';
import { arredondar, num, txt } from './mapa-cadastros.js';
import { dataIso, origemDoCodigo } from './mapa-movimentos.js';
import { blocos, inNumeros } from './movimentos.js';

/** Notas emitidas nos últimos dias são lidas inteiras; as mais antigas, só as canceladas. */
const DIAS_NOTAS_NOVAS = 3;
const DIAS_CANCELAMENTO = 30;

const PENDENCIA_SEGURA = 'NOTA_CANCELADA_PEDIDO_ABERTO';

export interface ContextoNotaSaida {
  fila: Fila;
  oracle: FonteDados;
  log: Logger;
  cfg: Pick<ConfigConector, 'oracle' | 'movimentos'>;
  origem?: string;
}

export interface ContagemNotas {
  lidas: number;
  enfileiradas: number;
  canceladas: number;
  /** Canceladas no Winthor com o pedido ainda aberto. */
  seguradas: number;
  retidas: number;
}

export interface NotaMapeada { payload: Record<string, unknown>; numero: string; falta: string | null }

export function mapearNotaSaida(l: Linha): NotaMapeada {
  const codigo = txt(l.CODIGO_ERP) ?? '';
  const chave = (txt(l.CHAVE_NFE) ?? '').replace(/\D/g, '');
  const temChave = chave.length === 44;
  // A chave traz modelo, série e número como a SEFAZ autorizou; o cadastro pode ter série em texto.
  const serie = temChave ? String(Number(chave.slice(22, 25))) : txt(l.SERIE) ?? '';
  const numeroNf = temChave ? String(Number(chave.slice(25, 34))) : String(num(l.NUMERO_NOTA) ?? '');
  const volumes = num(l.QTD_VOLUMES);
  const peso = num(l.PESO_BRUTO);
  const frete = num(l.VALOR_FRETE);
  const protocolo = (txt(l.PROTOCOLO) ?? '').replace(/\D/g, '');
  const saida = dataIso(l.DATA_SAIDA);
  const situacao = txt(l.SITUACAO);
  const payload: Record<string, unknown> = {
    codigo_erp: codigo,
    codigo_erp_nf: codigo,
    pedido_codigo_erp: txt(l.PEDIDO_CODIGO_ERP),
    modelo: temChave ? chave.slice(20, 22) : '55',
    numero_nf: numeroNf,
    serie,
    situacao,
    data_emissao: saida,
    tipo_ambiente: txt(l.AMBIENTE) === '2' ? '2' : '1',
    valor_total_nf: arredondar(num(l.VALOR_TOTAL) ?? 0, 2),
    ...(temChave ? { chave_acesso: chave } : {}),
    ...(protocolo && protocolo.length <= 20 ? { protocolo_autorizacao: protocolo } : {}),
    ...(frete !== undefined && frete > 0 ? { valor_frete: arredondar(frete, 2) } : {}),
    ...(volumes !== undefined && volumes > 0 ? { qtd_volumes: Math.round(volumes) } : {}),
    ...(peso !== undefined && peso > 0 ? { peso_bruto: arredondar(peso, 3) } : {}),
  };
  const falta = !numeroNf ? 'o número' : !saida ? 'a data' : situacao === 'AUTORIZADA' && !temChave ? 'a chave de acesso' : null;
  return { payload, numero: serie ? `${numeroNf}-${serie}` : numeroNf, falta };
}

export async function lerNotasSaida(ctx: ContextoNotaSaida): Promise<ContagemNotas> {
  const c: ContagemNotas = { lidas: 0, enfileiradas: 0, canceladas: 0, seguradas: 0, retidas: 0 };
  const m = ctx.cfg.movimentos;
  if (!m.ativo || !m.pedidos || !m.notaSaida || !m.dataCorte) return c;
  const { fila } = ctx;
  const view = `${ctx.cfg.oracle.schema}.WMS_CLT_NFSAIDA`;
  const linhas = await ctx.oracle.consultar(
    `SELECT * FROM ${view}
      WHERE DATA_SAIDA >= GREATEST(TO_DATE(:corte, 'YYYY-MM-DD'), TRUNC(SYSDATE) - :antigas)
        AND SITUACAO <> 'AGUARDANDO'
        AND (DATA_SAIDA >= TRUNC(SYSDATE) - :novas OR SITUACAO = 'CANCELADA')
      ORDER BY NUMTRANSVENDA`,
    { corte: m.dataCorte, antigas: DIAS_CANCELAMENTO, novas: DIAS_NOTAS_NOVAS },
  );

  const canceladas: { linha: Linha; chave: string; pedido: string; numero: string }[] = [];
  fila.emTransacao(() => {
    for (const l of linhas) {
      const chave = String(l.CODIGO_ERP ?? '');
      const pedido = String(l.PEDIDO_CODIGO_ERP ?? '');
      const doPedido = fila.registroDe('documento_saida', pedido);
      if (!doPedido) continue; // pedido que não passou por este conector
      c.lidas++;
      const nota = fila.registroDe('nota_saida', chave);
      const { payload, numero, falta } = mapearNotaSaida(l);
      if (l.SITUACAO === 'CANCELADA') {
        if (nota) {
          if (nota.cancelado_em === null) canceladas.push({ linha: l, chave, pedido, numero });
        } else if (fila.conhecido('nota_saida', chave)) {
          // Cancelada antes de sair da fila: o WMS nem precisa saber.
          fila.enfileirarCancelamento({ entidade: 'nota_saida', codigoErp: chave, motivo: 'Nota cancelada no Winthor antes de ir ao WMS' });
          fila.resolverPendencia('nota_saida', chave);
        }
        continue;
      }
      if (nota?.cancelado_em) continue;
      // Pedido cancelado no WMS ou sendo trocado: a nota espera a versão nova dele.
      const ultima = fila.ultimaMensagem('documento_saida', pedido);
      const trocando = ultima?.operacao === 'cancelar' && !['ENVIADO', 'DESCARTADO'].includes(ultima.estado);
      if (doPedido.cancelado_em !== null || trocando) continue;
      // `parceiro` guarda o pedido: é por ele que a tela mostra a nota.
      fila.anotarDocumento({ entidade: 'nota_saida', chave, numero, parceiro: pedido });
      if (falta) {
        c.retidas++;
        fila.registrarPendencia({ entidade: 'nota_saida', chave, codigo: 'NOTA_INCOMPLETA', mensagem: `Falta ${falta} da nota do ${pedido} no Winthor. Ela não foi enviada ao WMS.` });
        continue;
      }
      fila.resolverPendencia('nota_saida', chave, 'NOTA_INCOMPLETA');
      const r = fila.enfileirar({ entidade: 'nota_saida', codigoErp: chave, payload, prioridade: PRIORIDADE.NOTA_SAIDA, origem: ctx.origem ?? 'leitura' });
      if (r === 'novo' || r === 'atualizado') c.enfileiradas++;
    }
  });
  if (canceladas.length) await tratarCanceladas(ctx, view, canceladas, c);
  if (c.enfileiradas || c.canceladas || c.retidas) ctx.log.info('movimento.nota_saida', { ...c });
  return c;
}

async function tratarCanceladas(ctx: ContextoNotaSaida, view: string, notas: { linha: Linha; chave: string; pedido: string; numero: string }[], c: ContagemNotas): Promise<void> {
  const { fila } = ctx;
  const s = ctx.cfg.oracle.schema;
  const cancelados = new Set<string>();
  const refaturados = new Set<string>();
  if (ctx.cfg.movimentos.segurarNotaCancelada) {
    for (const b of blocos([...new Set(notas.map((n) => origemDoCodigo(n.pedido)!.numero))])) {
      const ped = inNumeros('NUMERO', b);
      for (const l of await ctx.oracle.consultar(`SELECT CODIGO_ERP, CANCELADO FROM ${s}.WMS_CLT_PEDIDOS_SITUACAO WHERE ORIGEM = :origem AND ${ped.sql}`, { origem: 'PED', ...ped.binds })) {
        if (Number(l.CANCELADO) === 1) cancelados.add(String(l.CODIGO_ERP));
      }
      const nf = inNumeros('NUMERO_PEDIDO', b);
      for (const l of await ctx.oracle.consultar(`SELECT CODIGO_ERP, PEDIDO_CODIGO_ERP FROM ${view} WHERE SITUACAO = 'AUTORIZADA' AND ${nf.sql}`, nf.binds)) {
        // Só vale depois que a nota nova chegou ao WMS: é ela que protege o pedido lá.
        if (fila.registroDe('nota_saida', String(l.CODIGO_ERP))?.cancelado_em === null) refaturados.add(String(l.PEDIDO_CODIGO_ERP));
      }
    }
  }
  fila.emTransacao(() => {
    for (const n of notas) {
      const certo = !ctx.cfg.movimentos.segurarNotaCancelada || cancelados.has(n.pedido) || refaturados.has(n.pedido) || fila.registroDe('documento_saida', n.pedido)?.cancelado_em != null;
      if (!certo) {
        c.seguradas++;
        // O pedido pode mudar ou ser cancelado: volta a ser acompanhado.
        fila.reabrirAcompanhamento('documento_saida', n.pedido);
        const r = fila.registrarPendencia({
          entidade: 'nota_saida', chave: n.chave, codigo: PENDENCIA_SEGURA,
          mensagem: `A nota ${n.numero} foi cancelada no Winthor e o ${n.pedido} continua aberto, sem nota nova. O WMS ainda mostra a nota antiga.`,
        });
        if (r === 'nova') ctx.log.warn('movimento.nota_cancelada_segurada', { chave: n.chave, pedido: n.pedido });
        continue;
      }
      const r = fila.enfileirarCancelamento({
        entidade: 'nota_saida', codigoErp: n.chave, motivo: 'Nota fiscal cancelada no Winthor', origem: ctx.origem ?? 'leitura',
        dados: { pedido_codigo_erp: n.pedido, codigo_erp_nf: n.chave, numero: n.numero, data_cancelamento: dataIso(n.linha.DATA_CANCELAMENTO) ?? new Date().toISOString() },
      });
      if (r !== 'novo') continue;
      c.canceladas++;
      fila.resolverPendencia('nota_saida', n.chave, PENDENCIA_SEGURA);
      ctx.log.info('movimento.nota_cancelada', { chave: n.chave, pedido: n.pedido });
    }
  });
}
