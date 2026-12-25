/**
 * Conciliação diária: compara o Winthor com o WMS e mostra o que não bate. Só leitura dos dois
 * lados; quem corrige é uma pessoa ou as rotinas de sempre.
 *
 * Documentos (últimos dias, nunca antes da data de início):
 *   FALTA_NO_WMS      vale no Winthor e não existe no WMS
 *   CANCELADO_NO_WMS  vale no Winthor e está cancelado no WMS
 *   SO_NO_WMS         vale no WMS e foi cancelado ou excluído no Winthor
 *   ITENS_DIFERENTES  existe nos dois com produtos ou quantidades diferentes
 * Estoque (desligado até a contagem inicial):
 *   ESTOQUE_DIFERENTE saldo do Winthor diferente do físico no WMS
 *
 * Para não dar alarme falso: o que está na fila, em Pendências ou acabou de ser liberado conta
 * como "a caminho", e toda diferença é lida de novo nos dois lados antes de ser registrada.
 */
import type { ConfigConector } from '../motor/config.js';
import { ConsultaWms, type DocumentoNoWms, type EntidadeDocumento } from '../motor/envio/consulta-wms.js';
import type { Transporte } from '../motor/envio/transporte.js';
import type { DiferencaConciliacao, Fila } from '../motor/fila/fila.js';
import { lerNaMesmaFoto } from '../motor/fonte.js';
import { diferencasItens, quantidadesPorProduto } from '../motor/itens.js';
import type { Logger } from '../motor/log.js';
import { mapearNfEntrada, mapearPedido, origemDoCodigo, type DocumentoMapeado } from './leitores/mapa-movimentos.js';
import { blocos, inNumeros, itensPorNumero } from './leitores/movimentos.js';
import type { FonteDados, Linha } from './oracle/fonte.js';

export interface ContextoConciliacao {
  fila: Fila;
  oracle: FonteDados;
  log: Logger;
  cfg: ConfigConector;
  transporte: Transporte;
  parando?: () => boolean;
  /** Testes: ritmo e espera menores. */
  consulta?: { porSegundo?: number; esperaMs?: number };
  agora?: () => number;
}

export interface ResultadoConciliacao { conferidos: number; aCaminho: number; diferencas: number }

type Origem = 'PED' | 'REQ' | 'NFE';
interface Esperado { doc: DocumentoMapeado; faturado: boolean; aguardandoLeitura: boolean }

const TOLERANCIA_ESTOQUE = 0.001;
/** Limite do WMS para consulta por lista de produtos. */
const PRODUTOS_POR_CONSULTA = 100;
const entidadeDe = (o: Origem): EntidadeDocumento => (o === 'NFE' ? 'documento_entrada' : 'documento_saida');
const dataSql = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Primeiro dia comparado: N dias atrás, mas nunca antes da data de início do cliente. */
function inicioDoPeriodo(cfg: ConfigConector, agora: number): Date {
  const d = new Date(agora);
  const janela = new Date(d.getFullYear(), d.getMonth(), d.getDate() - cfg.conciliacao.dias);
  const corte = cfg.movimentos.dataCorte ? new Date(`${cfg.movimentos.dataCorte}T00:00:00`) : janela;
  return corte > janela ? corte : janela;
}

/** Documentos que valem no Winthor: por data, ou só os números pedidos. */
async function lerDoWinthor(ctx: ContextoConciliacao, origem: Origem, f: { desde: Date } | { numeros: number[] }): Promise<Map<string, Esperado>> {
  const s = ctx.cfg.oracle.schema;
  const nota = origem === 'NFE';
  const mapa = new Map<string, Esperado>();
  await lerNaMesmaFoto(ctx.oracle, async (leitor) => {
    const cabs: Linha[] = [];
    if ('desde' in f) {
      const binds = { corte: ctx.cfg.movimentos.dataCorte, desde: dataSql(f.desde) };
      cabs.push(...await leitor.consultar(nota
        ? `SELECT * FROM ${s}.WMS_CLT_NFENT WHERE DATA_ENTRADA >= GREATEST(TO_DATE(:corte, 'YYYY-MM-DD'), TO_DATE(:desde, 'YYYY-MM-DD')) AND CANCELADA = 0`
        : `SELECT * FROM ${s}.WMS_CLT_PEDIDOS_TODOS WHERE ORIGEM = :origem AND DATA_PEDIDO >= TO_DATE(:desde, 'YYYY-MM-DD') AND DATA_EMISSAO >= TO_DATE(:corte, 'YYYY-MM-DD')`,
      nota ? binds : { ...binds, origem }));
    } else {
      for (const b of blocos([...new Set(f.numeros)])) {
        const inn = inNumeros(nota ? 'NUMTRANSENT' : 'NUMERO', b);
        cabs.push(...await leitor.consultar(nota
          ? `SELECT * FROM ${s}.WMS_CLT_NFENT WHERE CANCELADA = 0 AND ${inn.sql}`
          : `SELECT * FROM ${s}.WMS_CLT_PEDIDOS_TODOS WHERE ORIGEM = :origem AND ${inn.sql}`, nota ? inn.binds : { origem, ...inn.binds }));
      }
    }
    if (!cabs.length) return;
    const coluna = nota ? 'NUMTRANSENT' : 'NUMERO';
    const itens = await itensPorNumero(ctx, leitor, nota ? 'WMS_CLT_NFENT_ITEM' : 'WMS_CLT_PEDIDOS_ITEM', coluna, nota ? '' : 'ORIGEM = :origem', nota ? {} : { origem }, cabs.map((c) => Number(c[coluna])));
    for (const cab of cabs) {
      const linhas = itens.get(Number(cab[coluna])) ?? [];
      const doc = nota ? mapearNfEntrada(cab, linhas) : mapearPedido(cab, linhas);
      const faturado = String(cab.POSICAO ?? '') === 'F';
      mapa.set(doc.codigoErp, { doc, faturado, aguardandoLeitura: nota ? false : !faturado && !cab.LOCALIZACAOPEDIDO });
    }
  });
  return mapa;
}

/** Números que o Winthor tem como cancelados, e os que não existem mais nele. */
async function semValorNoWinthor(ctx: ContextoConciliacao, origem: Origem, numeros: number[]): Promise<{ cancelados: Set<number>; ausentes: Set<number> }> {
  const s = ctx.cfg.oracle.schema;
  const ausentes = new Set(numeros);
  const cancelados = new Set<number>();
  for (const b of blocos(numeros)) {
    const inn = inNumeros(origem === 'NFE' ? 'NUMTRANSENT' : 'NUMERO', b);
    const linhas = await ctx.oracle.consultar(origem === 'NFE'
      ? `SELECT NUMTRANSENT AS NUMERO, CANCELADA AS CANCELADO FROM ${s}.WMS_CLT_NFENT WHERE ${inn.sql}`
      : `SELECT NUMERO, CANCELADO FROM ${s}.WMS_CLT_PEDIDOS_SITUACAO WHERE ORIGEM = :origem AND ${inn.sql}`, origem === 'NFE' ? inn.binds : { origem, ...inn.binds });
    for (const l of linhas) {
      const n = Number(l.NUMERO ?? l.NUMTRANSENT);
      ausentes.delete(n);
      if (Number(l.CANCELADO ?? l.CANCELADA) === 1) cancelados.add(n);
    }
  }
  return { cancelados, ausentes };
}

function compararItens(ctx: ContextoConciliacao, e: Esperado, w: DocumentoNoWms): string[] {
  const doWinthor = quantidadesPorProduto((e.doc.payload.itens as { produto_codigo_erp: string; quantidade: number }[]).map((i) => ({ produto: i.produto_codigo_erp, quantidade: i.quantidade })));
  const porId = w.itens.some((i) => !i.produto) ? ctx.fila.chavesPorIdLogitrack('produto', doWinthor.keys()) : new Map<string, string>();
  const conhecidos: { produto: string; quantidade: number }[] = [];
  const semCodigo: number[] = [];
  for (const i of w.itens) {
    const produto = i.produto ?? porId.get(i.produtoId);
    if (produto) conhecidos.push({ produto, quantidade: i.quantidade });
    else semCodigo.push(i.quantidade);
  }
  const doWms = quantidadesPorProduto(conhecidos);
  if (semCodigo.length) {
    // Produto que o conector não traduz: se as quantidades que sobram são as mesmas, está certo.
    const sobra = [...doWinthor].filter(([p]) => !doWms.has(p));
    const ordem = (l: number[]) => JSON.stringify([...l].sort((a, b) => a - b));
    if (ordem(sobra.map(([, q]) => q)) !== ordem(semCodigo)) return [`${semCodigo.length} ${semCodigo.length === 1 ? 'item' : 'itens'} no WMS sem correspondente no Winthor`];
    for (const [p, q] of sobra) doWms.set(p, q);
  }
  if (w.parcial) for (const [p, q] of [...doWinthor]) if (!doWms.has(p) || doWms.get(p)! < q) { doWinthor.delete(p); doWms.delete(p); }
  if (e.faturado) {
    // Faturado com menos do que foi ao WMS é corte, e não diferença.
    for (const [p, q] of [...doWms]) if ((doWinthor.get(p) ?? 0) <= q) { doWms.delete(p); doWinthor.delete(p); }
  }
  return diferencasItens(doWms, doWinthor, { esperado: 'WMS', encontrado: 'Winthor' });
}

const resumir = (d: string[]) => `${d.slice(0, 10).join('; ')}${d.length > 10 ? ` (+${d.length - 10})` : ''}`;

async function compararUm(ctx: ContextoConciliacao, wms: ConsultaWms, e: Esperado): Promise<DiferencaConciliacao | null> {
  const { entidade, codigoErp: chave, payload } = e.doc;
  const base = { entidade, chave, numero: String(payload.numero_nota ?? payload.numero_pedido ?? e.doc.numero) };
  const w = await wms.documento(entidade, chave);
  if (!w || w.status === 99) {
    const reg = ctx.fila.registroDe(entidade, chave);
    return { ...base, codigo: 'FALTA_NO_WMS', detalhe: `${e.faturado ? 'Já faturado no Winthor' : 'Vale no Winthor'} e não está no WMS. ${reg ? 'O WMS tinha aceitado, e não tem mais.' : 'O conector não chegou a enviar.'}` };
  }
  if (!w.ativo) return { ...base, codigo: 'CANCELADO_NO_WMS', detalhe: `${e.faturado ? 'Já faturado no Winthor' : 'Vale no Winthor'} e está cancelado no WMS.` };
  if (e.doc.pendencia) return null; // o motivo já está em Pendências
  const dif = compararItens(ctx, e, w);
  return dif.length ? { ...base, codigo: 'ITENS_DIFERENTES', detalhe: resumir(dif) } : null;
}

export async function conciliarDocumentos(ctx: ContextoConciliacao): Promise<ResultadoConciliacao> {
  const { fila, cfg } = ctx;
  const m = cfg.movimentos;
  const relogio = ctx.agora ?? Date.now;
  const inicio = relogio();
  const desde = inicioDoPeriodo(cfg, inicio);
  const wms = new ConsultaWms({ transporte: ctx.transporte, timeoutMs: cfg.api.timeoutMs, parando: ctx.parando, ...ctx.consulta });
  const origens = ([m.pedidos && 'PED', m.requisicoes && 'REQ', m.nfEntrada && 'NFE'] as (Origem | false)[]).filter((o): o is Origem => o !== false);

  const candidatos: DiferencaConciliacao[] = [];
  const vistos = new Set<string>();
  let conferidos = 0;
  let aCaminho = 0;
  const id = (e: string, c: string) => `${e}:${c}`;

  // 1. Tudo o que vale no Winthor tem de estar no WMS, igual.
  for (const origem of origens) {
    const entidade = entidadeDe(origem);
    const doPeriodo = await lerDoWinthor(ctx, origem, { desde });
    // Digitado antes do período e enviado agora: o conector sabe quais são.
    const enviados = fila.aceitosDesde(entidade, desde.getTime()).map((c) => origemDoCodigo(c)).filter((o) => o?.origem === origem && !doPeriodo.has(`WTH-${origem}-${o.numero}`)).map((o) => o!.numero);
    const todos = new Map([...doPeriodo, ...(enviados.length ? await lerDoWinthor(ctx, origem, { numeros: enviados }) : [])]);
    for (const [chave, e] of todos) {
      vistos.add(id(entidade, chave));
      if (fila.emAndamento(entidade, chave) || (e.aguardandoLeitura && !fila.conhecido(entidade, chave))) { aCaminho++; continue; }
      conferidos++;
      const d = await compararUm(ctx, wms, e);
      if (d) candidatos.push(d);
    }
  }

  // 2. Tudo o que vale no WMS tem de valer no Winthor.
  const soNoWms = async (origem: Origem, chaves: string[]): Promise<DiferencaConciliacao[]> => {
    const entidade = entidadeDe(origem);
    const numeros = new Map(chaves.map((c) => [origemDoCodigo(c)!.numero, c]));
    if (!numeros.size) return [];
    const { cancelados, ausentes } = await semValorNoWinthor(ctx, origem, [...numeros.keys()]);
    const saida: DiferencaConciliacao[] = [];
    for (const [n, chave] of numeros) {
      // Não existe aqui e o conector não enviou: é de outra filial que usa o mesmo WMS.
      const sumiu = ausentes.has(n) && fila.registroDe(entidade, chave) !== undefined;
      if (!cancelados.has(n) && !sumiu) continue;
      if (fila.emAndamento(entidade, chave)) { aCaminho++; continue; }
      saida.push({ codigo: 'SO_NO_WMS', entidade, chave, numero: fila.numeroDe(entidade, chave) ?? (origem === 'NFE' ? null : String(n)), detalhe: `${sumiu ? 'Não existe mais no Winthor' : 'Cancelado no Winthor'} e continua valendo no WMS.` });
    }
    return saida;
  };
  for (const entidade of new Set(origens.map(entidadeDe))) {
    const lista = await wms.documentosDesde(entidade, desde);
    for (const origem of origens.filter((o) => entidadeDe(o) === entidade)) {
      const restam = [...lista].filter(([c, ativo]) => ativo && origemDoCodigo(c)?.origem === origem && !vistos.has(id(entidade, c))).map(([c]) => c);
      conferidos += restam.length;
      candidatos.push(...await soNoWms(origem, restam));
    }
  }

  // 3. Alguém pode ter mexido enquanto a comparação rodava: confirma cada diferença nos dois lados.
  const itens: DiferencaConciliacao[] = [];
  for (const origem of origens) {
    const entidade = entidadeDe(origem);
    const meus = candidatos.filter((c) => c.entidade === entidade && origemDoCodigo(c.chave)?.origem === origem);
    const inversos = meus.filter((c) => c.codigo === 'SO_NO_WMS');
    const diretos = meus.filter((c) => c.codigo !== 'SO_NO_WMS');
    const agora = diretos.length ? await lerDoWinthor(ctx, origem, { numeros: diretos.map((c) => origemDoCodigo(c.chave)!.numero) }) : new Map<string, Esperado>();
    for (const c of diretos) {
      const e = agora.get(c.chave);
      if (!e) continue; // cancelado agora há pouco: as rotinas cuidam
      const d = await compararUm(ctx, wms, e);
      if (!d) continue;
      if (fila.emAndamento(entidade, c.chave)) { aCaminho++; conferidos--; continue; }
      itens.push(d);
    }
    const ativos: string[] = [];
    for (const c of inversos) if ((await wms.documento(entidade, c.chave))?.ativo) ativos.push(c.chave);
    itens.push(...await soNoWms(origem, ativos));
  }

  fila.gravarConciliacao({ tipo: 'documentos', inicio, desde: desde.getTime(), conferidos, aCaminho, itens });
  ctx.log[itens.length ? 'warn' : 'info']('conciliacao.documentos', { conferidos, a_caminho: aCaminho, diferencas: itens.length, exemplos: itens.slice(0, 5).map((i) => `${i.chave}:${i.codigo}`) });
  return { conferidos, aCaminho, diferencas: itens.length };
}

type Saldos = Map<string, { quantidade: number; descricao: string }>;
const saldoDe = (l: Linha) => ({ quantidade: Number(l.QUANTIDADE), descricao: String(l.DESCRICAO ?? '') });

export async function conciliarEstoque(ctx: ContextoConciliacao): Promise<ResultadoConciliacao> {
  const inicio = (ctx.agora ?? Date.now)();
  const wms = new ConsultaWms({ transporte: ctx.transporte, timeoutMs: ctx.cfg.api.timeoutMs, parando: ctx.parando, ...ctx.consulta });
  const doWms = await wms.estoque();
  const doWinthor: Saldos = new Map();
  await ctx.oracle.emBlocos(`SELECT PRODUTO_CODIGO_ERP, DESCRICAO, QUANTIDADE FROM ${ctx.cfg.oracle.schema}.WMS_CLT_ESTOQUE`, {}, 1000, async (linhas) => {
    for (const l of linhas) doWinthor.set(String(l.PRODUTO_CODIGO_ERP), saldoDe(l));
  });
  const produtos = new Set([...doWinthor.keys(), ...doWms.keys()]);
  const difere = (p: string, w: Saldos, l: Saldos) => Math.abs((w.get(p)?.quantidade ?? 0) - (l.get(p)?.quantidade ?? 0)) > TOLERANCIA_ESTOQUE;
  const suspeitos = [...produtos].filter((p) => difere(p, doWinthor, doWms));

  // Produto pode ter girado entre uma leitura e outra: lê os suspeitos de novo, os dois lados
  // em seguida, e só registra o que continuar diferente.
  const itens: DiferencaConciliacao[] = [];
  for (const bloco of blocos(suspeitos, PRODUTOS_POR_CONSULTA)) {
    const l = await wms.estoqueDe(bloco);
    const w: Saldos = new Map();
    const numeros = bloco.map((p) => Number(origemProduto(p))).filter((n) => Number.isInteger(n) && n > 0);
    if (numeros.length) {
      const inn = inNumeros('CODPROD', numeros);
      for (const x of await ctx.oracle.consultar(`SELECT PRODUTO_CODIGO_ERP, DESCRICAO, QUANTIDADE FROM ${ctx.cfg.oracle.schema}.WMS_CLT_ESTOQUE WHERE ${inn.sql}`, inn.binds)) w.set(String(x.PRODUTO_CODIGO_ERP), saldoDe(x));
    }
    for (const p of bloco) {
      if (!difere(p, w, l)) continue;
      itens.push({
        codigo: 'ESTOQUE_DIFERENTE', entidade: 'produto', chave: p, numero: origemProduto(p), noErp: w.get(p)?.quantidade ?? 0, noWms: l.get(p)?.quantidade ?? 0,
        detalhe: doWinthor.get(p)?.descricao || doWms.get(p)?.descricao || w.get(p)?.descricao || l.get(p)?.descricao || '',
      });
    }
  }
  itens.sort((a, b) => Math.abs(b.noErp! - b.noWms!) - Math.abs(a.noErp! - a.noWms!));
  ctx.fila.gravarConciliacao({ tipo: 'estoque', inicio, desde: null, conferidos: produtos.size, aCaminho: 0, itens });
  ctx.log[itens.length ? 'warn' : 'info']('conciliacao.estoque', { conferidos: produtos.size, acertaram_na_segunda_leitura: suspeitos.length - itens.length, diferencas: itens.length });
  return { conferidos: produtos.size, aCaminho: 0, diferencas: itens.length };
}

const origemProduto = (chave: string) => /^WTH-PROD-(.+)$/.exec(chave)?.[1] ?? null;
