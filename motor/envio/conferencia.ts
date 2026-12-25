/**
 * Leitura de volta: depois que o LogiTrack aceita um documento, o conector busca o documento
 * lá e compara item por item com o que enviou. Só então ele vira "conferido".
 *
 * Pega o que a resposta do envio não mostra: gravação incompleta, e a resposta que se perdeu
 * quando o documento mudou no ERP antes da nova tentativa (o WMS responde "já existe" e
 * continua com a versão antiga).
 */
import { randomUUID } from 'node:crypto';
import { ENTIDADES } from '../contrato.js';
import type { Fila, Mensagem } from '../fila/fila.js';
import { arredondarQtd, diferencasItens, quantidadesPorProduto } from '../itens.js';
import { ErroTransporte, type Transporte } from './transporte.js';

/** Respostas do envio que significam "o WMS tem o documento inteiro". */
export const STATUS_ACEITE_COMPLETO: ReadonlySet<string> = new Set(['created', 'repaired', 'already_exists', 'already_processed']);
/** Status do documento no WMS: 8 cancelando, 9 cancelado, 99 excluído. */
const STATUS_WMS_INATIVO = new Set([8, 9, 99]);
/** A consulta do WMS devolve no máximo este número de linhas de itens. */
export const MAX_LINHAS_CONSULTA_WMS = 1000;

/** O documento no WMS não é o que foi enviado: uma pessoa precisa olhar. */
export class DivergenciaWms extends Error {
  constructor(motivo: string) {
    super(motivo);
    this.name = 'DivergenciaWms';
  }
}

export interface OpcoesConferencia {
  fila: Pick<Fila, 'chavesPorIdLogitrack'>;
  transporte: Transporte;
  timeoutMs?: number;
}

export interface DocumentoConferido {
  /** Produto -> quantidade gravada no WMS. */
  itens: Map<string, number>;
  /** O WMS só mostrou parte das linhas (documento grande): conferido pelas linhas mostradas e pela contagem gravada. */
  parcial: boolean;
}

export function itensEnviados(m: Mensagem): Map<string, number> {
  const p = JSON.parse(m.payload ?? '{}') as { itens?: { produto_codigo_erp: string; quantidade: number }[] };
  return quantidadesPorProduto((p.itens ?? []).map((i) => ({ produto: String(i.produto_codigo_erp), quantidade: Number(i.quantidade) })));
}

const linhasDe = (m: Mensagem) => (JSON.parse(m.payload ?? '{}') as { itens?: { codigo_item_erp?: string; produto_codigo_erp: string; quantidade: number }[] }).itens ?? [];

/** Pedido com código de linha: cada linha tem de estar no WMS com o mesmo produto e a mesma quantidade. */
function conferirLinhas(m: Mensagem, gravadas: Record<string, unknown>[]): void {
  const enviadas = linhasDe(m);
  // WMS que não devolve o código da linha: vale a comparação por produto, logo abaixo.
  if (!enviadas.length || !enviadas.every((i) => i.codigo_item_erp) || !gravadas.some((l) => l.codigo_erp)) return;
  const doWms = new Map(gravadas.map((l) => [String(l.codigo_erp ?? ''), `${String(l.codigo_erp_produto ?? '')}|${arredondarQtd(Number(l.quantidade))}`]));
  const cortado = gravadas.length >= MAX_LINHAS_CONSULTA_WMS && enviadas.length > gravadas.length;
  const erradas = enviadas.filter((i) => {
    const w = doWms.get(i.codigo_item_erp!);
    return w === undefined ? !cortado : w !== `${i.produto_codigo_erp}|${arredondarQtd(Number(i.quantidade))}`;
  });
  if (erradas.length) throw new DivergenciaWms(`linhas no WMS diferentes das enviadas (${erradas.slice(0, 10).map((i) => `${i.produto_codigo_erp} linha ${i.codigo_item_erp}`).join('; ')})`);
}

async function buscar(op: OpcoesConferencia, m: Mensagem): Promise<Record<string, any>> {
  let resp;
  try {
    resp = await op.transporte.enviar({
      metodo: 'GET', caminho: `${ENTIDADES[m.entidade].caminho}/${encodeURIComponent(m.codigo_erp)}`,
      cabecalhos: { 'x-request-id': randomUUID() }, timeoutMs: op.timeoutMs,
    });
  } catch (e) {
    throw new Error(`WMS indisponível para conferência (${e instanceof ErroTransporte ? e.tipo : 'erro'}): ${(e as Error).message}`);
  }
  if (resp.status === 429 || resp.status >= 500 || resp.status === 408) throw new Error(`WMS indisponível para conferência (HTTP ${resp.status}).`);
  if (resp.status === 401) throw new Error('API Key recusada na conferência (HTTP 401).');
  if (resp.status === 404) throw new DivergenciaWms('o WMS não encontrou o documento na leitura de conferência');
  if (resp.status !== 200 || resp.corpo?.success !== true || !resp.corpo?.data || typeof resp.corpo.data !== 'object') {
    throw new DivergenciaWms(`resposta inesperada do WMS na conferência (HTTP ${resp.status})`);
  }
  return resp.corpo.data as Record<string, any>;
}

/**
 * Lê o documento no WMS e compara com o enviado.
 * Falha temporária: Error comum (tentar de novo). Diferença: DivergenciaWms.
 */
export async function conferirNoWms(op: OpcoesConferencia, m: Mensagem): Promise<DocumentoConferido> {
  if (!STATUS_ACEITE_COMPLETO.has(String(m.status_resposta ?? ''))) {
    throw new DivergenciaWms(`resposta do envio "${String(m.status_resposta)}" não garante o documento inteiro no WMS`);
  }
  const d = await buscar(op, m);
  if (String(d.codigo_erp ?? '') !== m.codigo_erp) throw new DivergenciaWms(`o WMS devolveu outro documento (${String(d.codigo_erp)})`);
  if (d.id_alteracao !== null && d.id_alteracao !== undefined) throw new DivergenciaWms(`o WMS devolveu uma alteração (${String(d.id_alteracao)}) em vez do original`);
  if (m.id_logitrack && String(d.id ?? '') !== m.id_logitrack) throw new DivergenciaWms('o documento no WMS não é o mesmo que foi aceito no envio');
  const status = Number(d.status ?? Number.NaN);
  if (!Number.isFinite(status)) throw new DivergenciaWms('o WMS não informou o status do documento');
  if (STATUS_WMS_INATIVO.has(status)) throw new DivergenciaWms(`o documento está ${status === 99 ? 'excluído' : 'cancelado'} no WMS (status ${status})`);
  if (m.entidade === 'documento_saida') {
    const enviado = (JSON.parse(m.payload ?? '{}') as { numero_pedido?: number }).numero_pedido;
    if (enviado !== undefined && Number(d.numero_pedido) !== Number(enviado)) throw new DivergenciaWms(`número do pedido diferente no WMS (${String(d.numero_pedido)})`);
  }

  const bruto = d[m.entidade === 'documento_saida' ? 'documento_saida_item' : 'documento_entrada_item'];
  const linhas = Array.isArray(bruto) ? (bruto as Record<string, unknown>[]) : [];
  if (linhas.length === 0) throw new DivergenciaWms('o WMS devolveu o documento sem itens');

  const enviados = itensEnviados(m);
  // Pedido traz o nosso código em cada item; nota traz só o id do produto no WMS, que o
  // conector guardou quando enviou o cadastro.
  const porId = linhas.some((l) => !l.codigo_erp_produto) ? op.fila.chavesPorIdLogitrack('produto', enviados.keys()) : new Map<string, string>();
  const conhecidos: { produto: string; quantidade: number }[] = [];
  const semCodigo: number[] = [];
  for (const l of linhas) {
    const produto = l.codigo_erp_produto ? String(l.codigo_erp_produto) : porId.get(String(l.produto_id ?? ''));
    if (produto) conhecidos.push({ produto, quantidade: Number(l.quantidade) });
    else semCodigo.push(arredondarQtd(Number(l.quantidade)));
  }
  const doWms = quantidadesPorProduto(conhecidos);
  conferirLinhas(m, linhas);
  const esperadas = linhasDe(m).length;
  const parcial = linhas.length >= MAX_LINHAS_CONSULTA_WMS && esperadas > linhas.length;

  if (parcial) {
    // Produto repetido em linhas que não vieram na consulta chega com menos aqui: só o excesso é erro.
    const repetido = esperadas > enviados.size;
    const dif = diferencasItens(new Map([...enviados].filter(([p, q]) => doWms.has(p) && !(repetido && doWms.get(p)! < q))), new Map([...doWms].filter(([p, q]) => !(repetido && q < (enviados.get(p) ?? 0)))), { esperado: 'enviado', encontrado: 'WMS' });
    if (dif.length || semCodigo.length) throw new DivergenciaWms(`itens no WMS diferentes do enviado (${dif.slice(0, 10).join('; ') || `${semCodigo.length} sem código`})`);
    if (m.itens_gravados !== esperadas) throw new DivergenciaWms(`o WMS mostrou ${linhas.length} de ${esperadas} itens e não confirmou quantos gravou`);
    return { itens: doWms, parcial: true };
  }

  if (semCodigo.length) {
    // Produto que o conector não sabe traduzir (ex.: histórico local perdido): os itens que
    // sobram dos dois lados precisam ter exatamente as mesmas quantidades.
    const sobra = [...enviados].filter(([p]) => !doWms.has(p));
    const iguais = JSON.stringify(sobra.map(([, q]) => q).sort((a, b) => a - b)) === JSON.stringify(semCodigo.sort((a, b) => a - b));
    if (!iguais) throw new DivergenciaWms(`${semCodigo.length} item(ns) no WMS não correspondem aos enviados`);
    for (const [p, q] of sobra) doWms.set(p, q);
  }
  const dif = diferencasItens(enviados, doWms, { esperado: 'enviado', encontrado: 'WMS' });
  if (dif.length) throw new DivergenciaWms(`itens no WMS diferentes do enviado (${dif.slice(0, 10).join('; ')}${dif.length > 10 ? `; +${dif.length - 10}` : ''})`);
  return { itens: doWms, parcial: false };
}
