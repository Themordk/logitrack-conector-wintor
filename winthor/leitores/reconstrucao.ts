/**
 * Fila nova (computador trocado, fila perdida ou voltada da cópia de ontem): antes de ler
 * pedidos e notas, pergunta ao WMS o que já está lá e volta a acompanhar.
 *
 * Sem isto, um pedido já importado e depois cancelado no Winthor nunca seria cancelado no WMS:
 * ele não aparece mais entre os pedidos novos, e o conector não saberia que existe.
 *
 * - O selo gravado no WMS diz se os itens de lá são os mesmos do Winthor, sem ler cada documento.
 * - Itens diferentes (ou documento sem selo): lê os itens no WMS; a rotina de sempre faz a troca.
 * - Pedido ainda não marcado no Winthor segue o caminho normal: é enviado, o WMS responde que já
 *   tem, os itens são conferidos e só então ele é marcado.
 * - Documento que não existe neste Winthor fica como está. A conciliação diária mostra.
 */
import type { ConfigConector } from '../../motor/config.js';
import { ConsultaWms, type EntidadeDocumento } from '../../motor/envio/consulta-wms.js';
import { calcularSelo } from '../../motor/envio/selo.js';
import type { Transporte } from '../../motor/envio/transporte.js';
import type { Fila } from '../../motor/fila/fila.js';
import type { Logger } from '../../motor/log.js';
import { hashConteudo } from '../../motor/util.js';
import type { FonteDados, Linha } from '../oracle/fonte.js';
import { mapearNfEntrada, mapearPedido, origemDoCodigo, type DocumentoMapeado } from './mapa-movimentos.js';
import { itensPorNumero } from './movimentos.js';

const META = 'reconstrucao';
const DIAS = 60;

export interface ContextoReconstrucao {
  fila: Fila;
  oracle: FonteDados;
  log: Logger;
  cfg: Pick<ConfigConector, 'oracle' | 'movimentos' | 'modo' | 'api'>;
  transporte: Transporte;
  parando?: () => boolean;
  /** Confere as views antes de ler; sem elas, um campo faltando viraria decisão errada. */
  exigirViews?: (...nomes: string[]) => Promise<void>;
}

type DocWms = { codigo: string; id: string; selo: string | null; origem: 'PED' | 'REQ' | 'NFE'; numero: number };

const emCurso = new WeakMap<Fila, Promise<void>>();

/** Chamado antes das leituras de pedidos e notas. Só trabalha uma vez por fila. */
export async function garantirReconstrucao(ctx: ContextoReconstrucao): Promise<void> {
  const { fila } = ctx;
  if (ctx.cfg.modo === 'simulacao') return;
  const situacao = fila.lerMeta(META);
  if (situacao === 'feita') return;
  if (situacao === null && fila.temDocumentosAceitos()) return fila.gravarMeta(META, 'feita');
  let p = emCurso.get(fila);
  if (!p) emCurso.set(fila, (p = reconstruir(ctx).finally(() => emCurso.delete(fila))));
  try {
    await p;
  } catch (e) {
    throw new Error(`Fila nova neste computador: falta conferir com o WMS o que já foi enviado antes de ler pedidos e notas. ${(e as Error).message}`);
  }
}

/** A fila voltou de uma cópia: pode faltar o que foi enviado depois dela. */
export const pedirReconstrucao = (fila: Fila): void => fila.gravarMeta(META, 'pendente');

async function reconstruir(ctx: ContextoReconstrucao): Promise<void> {
  const { fila, cfg } = ctx;
  const { movimentos: mov } = cfg;
  await ctx.exigirViews?.(...(mov.pedidos || mov.requisicoes ? ['PEDIDOS_SITUACAO', 'PEDIDOS_TODOS', 'PEDIDOS_ITEM'] : []), ...(mov.nfEntrada ? ['NFENT', 'NFENT_ITEM'] : []));
  const wms = new ConsultaWms({ transporte: ctx.transporte, timeoutMs: cfg.api.timeoutMs, parando: ctx.parando });
  const listar = async (entidade: EntidadeDocumento, dias: number): Promise<DocWms[]> => (await wms.documentosAtivos(entidade, new Date(Date.now() - dias * 86_400_000)))
    .flatMap((d) => { const o = origemDoCodigo(d.codigo); return o && !fila.registroDe(entidade, d.codigo) ? [{ ...d, ...o }] : []; });

  const saidas = mov.pedidos || mov.requisicoes ? await listar('documento_saida', DIAS) : [];
  const entradas = mov.nfEntrada ? await listar('documento_entrada', mov.acompanhamentoNfDias) : [];
  let voltaram = 0;
  const adotar = (entidade: EntidadeDocumento, d: DocWms, payload: Record<string, unknown>, mapeado?: DocumentoMapeado): void => {
    fila.adotarDocumento({ entidade, chave: d.codigo, idLogitrack: d.id, origem: d.origem, numero: d.numero, payload, hash: hashConteudo(payload) });
    if (mapeado) fila.anotarDocumento({ entidade, chave: d.codigo, numero: String(mapeado.payload.numero_nota ?? mapeado.payload.numero_pedido ?? d.numero), parceiro: (mapeado.payload.parceiro_codigo_erp as string | undefined) ?? null, itens: mapeado.linhas });
    voltaram++;
  };
  const selo = (m: DocumentoMapeado): string | null => { try { return calcularSelo(m.payload.itens as unknown[]).codigo; } catch { return null; } };

  for (const origem of ['PED', 'REQ'] as const) {
    const docs = saidas.filter((d) => d.origem === origem);
    if (!docs.length) continue;
    const numeros = docs.map((d) => d.numero);
    const por = (view: string, ns: number[]) => itensPorNumero(ctx, ctx.oracle, view, 'NUMERO', 'ORIGEM = :origem', { origem }, ns);
    const situacao = await por('WMS_CLT_PEDIDOS_SITUACAO', numeros);
    const acompanhar = docs.filter((d) => {
      const s = situacao.get(d.numero)?.[0];
      return s && (Number(s.CANCELADO) === 1 || !['L', 'M'].includes(String(s.POSICAO)) || (origem === 'PED' && s.LOCALIZACAOPEDIDO != null));
    });
    const abertos = acompanhar.filter((d) => ['L', 'M'].includes(String(situacao.get(d.numero)![0]!.POSICAO)) && Number(situacao.get(d.numero)![0]!.CANCELADO) !== 1);
    const cabecalhos = await por('WMS_CLT_PEDIDOS_TODOS', acompanhar.map((d) => d.numero));
    const itens = await por('WMS_CLT_PEDIDOS_ITEM', abertos.map((d) => d.numero));
    for (const d of acompanhar) {
      const cab = cabecalhos.get(d.numero)?.[0];
      const m = cab ? mapearPedido(cab, itens.get(d.numero) ?? []) : undefined;
      // Cancelado ou faturado: a rotina de situação cancela no WMS ou encerra; o conteúdo não importa.
      if (!m || !abertos.includes(d)) { adotar('documento_saida', d, { ...(m?.payload ?? {}), codigo_erp: d.codigo, itens: [] }, m); continue; }
      if (d.selo && !m.pendencia && selo(m) === d.selo) { adotar('documento_saida', d, m.payload, m); continue; }
      const w = await wms.documento('documento_saida', d.codigo);
      if (!w?.ativo) continue;
      if (w.parcial || w.itens.some((i) => !i.produto)) {
        fila.registrarPendencia({ entidade: 'documento_saida', chave: d.codigo, codigo: 'DOCUMENTO_DIVERGENTE_NO_WMS', mensagem: 'A fila deste computador é nova e não foi possível comparar todos os itens deste pedido com o WMS. Confira o pedido nos dois sistemas.' });
        continue;
      }
      adotar('documento_saida', d, { ...m.payload, itens: w.itens.map((i) => ({ produto_codigo_erp: i.produto, quantidade: i.quantidade, ...(i.linha ? { codigo_item_erp: i.linha } : {}) })) }, m);
    }
  }

  if (entradas.length) {
    const por = (view: string, ns: number[]) => itensPorNumero(ctx, ctx.oracle, view, 'NUMTRANSENT', '', {}, ns);
    const cabecalhos = await por('WMS_CLT_NFENT', entradas.map((d) => d.numero));
    const itens = await por('WMS_CLT_NFENT_ITEM', entradas.filter((d) => cabecalhos.has(d.numero)).map((d) => d.numero));
    const janela = Math.max(Date.now() - mov.janelaNfDias * 86_400_000, Date.parse(`${mov.dataCorte ?? '9999-12-31'}T00:00:00Z`)) - 86_400_000;
    for (const d of entradas) {
      const cab: Linha | undefined = cabecalhos.get(d.numero)?.[0];
      if (!cab) continue;
      if (Number(cab.CANCELADA) === 1) { adotar('documento_entrada', d, { codigo_erp: d.codigo, itens: [] }); continue; }
      const m = mapearNfEntrada(cab, itens.get(d.numero) ?? []);
      const igual = d.selo !== null && !m.pendencia && selo(m) === d.selo;
      // Nota recente e diferente (ou sem selo): o caminho normal envia, confere os itens e avisa se não bater.
      const naJanela = !(cab.DATA_ENTRADA instanceof Date) || cab.DATA_ENTRADA.getTime() >= janela;
      if (igual || !naJanela) adotar('documento_entrada', d, m.payload, m);
    }
  }

  fila.gravarMeta(META, 'feita');
  if (saidas.length + entradas.length) {
    ctx.log.info('fila.reconstruida', { no_wms: saidas.length + entradas.length, acompanhados: voltaram });
    fila.registrarOperacao('conector', 'reconstruir-fila', { no_wms: saidas.length + entradas.length, acompanhados: voltaram }, voltaram);
  }
}
