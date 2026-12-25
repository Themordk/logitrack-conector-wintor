/**
 * Leitor de movimentos (Etapa E4): pedidos de venda, requisições e NF de entrada.
 *
 * Três rotinas, cada uma com seu intervalo (ver config "movimentos"):
 *
 * 1. lerPedidos (60 s) — WMS_CLT_PEDIDOS traz o que ainda não foi importado pelo WMS
 *    (pedido com LOCALIZACAOPEDIDO vazio e posição L/M; requisição liberada). Documento
 *    completo entra na fila; documento com problema fica retido com uma pendência.
 *
 * 2. acompanharPedidos (120 s) — WMS_CLT_PEDIDOS_SITUACAO, só para os documentos que o
 *    conector conhece (aceitos pelo WMS ou ainda na fila):
 *    - cancelado ou excluído no Winthor  -> cancela no WMS (ou descarta, se ainda não foi);
 *    - faturado (posição F)              -> encerra o acompanhamento;
 *    - itens mudaram depois do aceite    -> cancela no WMS e, com o cancelamento aceito, lê o
 *      pedido inteiro de novo e envia a versão nova. Se o WMS não deixa cancelar (conferência
 *      já começou), abre pendência com as diferenças e tenta de novo a cada 30 min.
 *
 * 3. lerNfEntrada (120 s) — NFs com entrada nos últimos N dias (janela móvel), mais as já
 *    enviadas em acompanhamento (para perceber cancelamento depois que saem da janela).
 *    Nota nova só é enviada depois de vir igual em duas leituras (pode estar em digitação).
 *
 * Cabeçalho e itens são lidos na mesma foto do banco, e o número de itens tem de bater com o
 * do cabeçalho: documento lido pela metade nunca é enviado.
 *
 * Regra que vale para todos: documento que o WMS JÁ ACEITOU nunca é reenviado como se fosse
 * novo. O WMS responderia "already_exists" sem aplicar a mudança, e a divergência ficaria
 * escondida. Pedido alterado passa antes pelo cancelamento; nota alterada vira pendência.
 */
import type { ConfigConector } from '../../motor/config.js';
import { dependenciasDoPayload, PRIORIDADE, type Entidade } from '../../motor/contrato.js';
import { NOVA_TENTATIVA_PEDIDA, ORIGEM_SUBSTITUICAO, ORIGEM_SUBSTITUICAO_CABECALHO, type Fila } from '../../motor/fila/fila.js';
import type { Logger } from '../../motor/log.js';
import type { FonteDados, Linha } from '../oracle/fonte.js';
import { lerNaMesmaFoto, type LeitorErp } from '../../motor/fonte.js';
import { hashConteudo } from '../../motor/util.js';
import {
  consolidarItens,
  diferencasItens,
  itensDoPedido,
  mapearNfEntrada,
  mapearPedido,
  mudancasNoCabecalho,
  mudancasNosItens,
  origemDoCodigo,
  quantidadesPorProduto,
  type DocumentoMapeado,
} from './mapa-movimentos.js';

/** Números por consulta com IN (o Oracle aceita até 1000). */
const BLOCO_IN = 500;
/** Ciclos seguidos sem encontrar o documento no Winthor antes de tratá-lo como excluído. */
const CICLOS_AUSENTE_PARA_EXCLUIR = 2;
/** Pedido/requisição aceito é acompanhado (cancelamento, alteração) por até 60 dias ou até faturar. */
const DIAS_ACOMPANHAMENTO_SAIDA = 60;
/** O WMS recusou cancelar a versão antiga: nova tentativa depois deste tempo. */
const ESPERA_APOS_RECUSA_MS = 30 * 60_000;

/** Pendências de conteúdo que somem sozinhas quando o documento é lido de novo sem o problema. */
const PENDENCIAS_DE_CONTEUDO = ['DOCUMENTO_INCOMPLETO', 'DOCUMENTO_SEM_ITENS', 'ITEM_QUANTIDADE_INVALIDA', 'NF_OPERACOES_MISTURADAS', 'LEITURA_INCOMPLETA'];

export interface ContextoMovimentos {
  fila: Fila;
  oracle: FonteDados;
  log: Logger;
  cfg: Pick<ConfigConector, 'oracle' | 'movimentos' | 'modo'>;
  origem?: string;
  /** Pede para a tarefa de cadastros rodar já (documento citou cadastro que o conector não conhece). */
  anteciparCadastros?: () => void;
}

export interface ContagemMovimentos {
  lidos: number;
  novos: number;
  atualizados: number;
  semMudanca: number;
  retidos: number;
  alteradosAposEnvio: number;
  cancelamentos: number;
  /** Pedidos alterados no Winthor que começaram a ser trocados no WMS. */
  substituidos: number;
  /** Notas vistas pela primeira vez (ou ainda mudando): saem quando vierem iguais em duas leituras. */
  emObservacao: number;
}

const nova = (): ContagemMovimentos => ({ lidos: 0, novos: 0, atualizados: 0, semMudanca: 0, retidos: 0, alteradosAposEnvio: 0, cancelamentos: 0, substituidos: 0, emObservacao: 0 });

export function blocos<T>(lista: T[], n = BLOCO_IN): T[][] {
  const r: T[][] = [];
  for (let i = 0; i < lista.length; i += n) r.push(lista.slice(i, i + n));
  return r;
}

/** `COLUNA IN (:n0, :n1, ...)` com variáveis de ligação. */
export function inNumeros(coluna: string, numeros: number[]): { sql: string; binds: Record<string, number> } {
  const binds: Record<string, number> = {};
  numeros.forEach((n, i) => { binds[`n${i}`] = n; });
  return { sql: `${coluna} IN (${numeros.map((_, i) => `:n${i}`).join(', ')})`, binds };
}

export async function itensPorNumero(ctx: { cfg: Pick<ConfigConector, 'oracle'> }, leitor: LeitorErp, view: string, colunaNumero: string, filtroExtra: string, bindsExtra: Record<string, unknown>, numeros: number[]): Promise<Map<number, Linha[]>> {
  const s = ctx.cfg.oracle.schema;
  const mapa = new Map<number, Linha[]>();
  for (const b of blocos([...new Set(numeros)])) {
    const inn = inNumeros(colunaNumero, b);
    const linhas = await leitor.consultar(
      `SELECT * FROM ${s}.${view} WHERE ${filtroExtra ? `${filtroExtra} AND ` : ''}${inn.sql}`,
      { ...bindsExtra, ...inn.binds },
    );
    for (const l of linhas) {
      const n = Number(l[colunaNumero]);
      const lista = mapa.get(n);
      if (lista) lista.push(l);
      else mapa.set(n, [l]);
    }
  }
  return mapa;
}

/**
 * Coloca na fila um documento lido do Winthor, respeitando a regra de ouro: o que o WMS já
 * aceitou não é reenviado como novo.
 */
function processarDocumento(ctx: ContextoMovimentos, d: DocumentoMapeado, c: ContagemMovimentos, prioridade: number): void {
  const { fila } = ctx;
  c.lidos++;
  fila.anotarDocumento({
    entidade: d.entidade, chave: d.codigoErp, numero: String(d.payload.numero_nota ?? d.payload.numero_pedido ?? d.numero),
    parceiro: (d.payload.parceiro_codigo_erp as string | undefined) ?? null, itens: d.linhas,
  });
  if (d.pendencia) {
    c.retidos++;
    if (fila.registrarPendencia({ entidade: d.entidade, chave: d.codigoErp, ...d.pendencia }) === 'nova') {
      ctx.log.warn('movimento.retido', { entidade: d.entidade, chave: d.codigoErp, codigo: d.pendencia.codigo, mensagem: d.pendencia.mensagem });
    }
    return;
  }
  for (const cod of PENDENCIAS_DE_CONTEUDO) fila.resolverPendencia(d.entidade, d.codigoErp, cod);

  const reg = fila.registroDe(d.entidade, d.codigoErp);
  if (reg && reg.cancelado_em === null) {
    if (reg.hash === hashConteudo(d.payload)) {
      c.semMudanca++;
      if (d.entidade === 'documento_saida') desistirDaSubstituicao(fila, d.codigoErp);
      else fila.resolverPendencia(d.entidade, d.codigoErp, 'DOCUMENTO_ALTERADO_APOS_ENVIO');
      // Pedido aceito que continua na view de pendentes = ainda sem marcação no Winthor.
      if (d.origem === 'PED' && ctx.cfg.modo !== 'simulacao' && ctx.cfg.movimentos.marcarPedidos && fila.reativarPosSeOrfao(d.entidade, d.codigoErp)) {
        ctx.log.info('marcacao.reativada', { chave: d.codigoErp, mensagem: 'Pedido aceito pelo WMS e ainda sem marcação no Winthor: marcação reagendada.' });
      }
    } else if (d.entidade === 'documento_saida') {
      const aceito = conteudoNoWms(fila, d.entidade, d.codigoErp, reg.hash);
      const cabecalho = aceito ? mudancasNoCabecalho(aceito, d.payload) : [];
      const mudou = aceito ? [...cabecalho, ...mudancasNosItens(itensDoConteudo(aceito), itensDoConteudo(d.payload))] : [];
      if (!aceito) {
        // Sem saber o que foi enviado, não cancela por conta própria.
        c.alteradosAposEnvio++;
        registrarAlteracao(ctx, d.entidade, d.codigoErp, d.payload);
      } else if (mudou.length) {
        c.alteradosAposEnvio++;
        substituir(ctx, d.codigoErp, mudou, c, cabecalho.length > 0);
      } else {
        // Só observação, vendedor ou valor: não justifica desfazer a separação.
        c.semMudanca++;
        desistirDaSubstituicao(fila, d.codigoErp);
      }
    } else {
      c.alteradosAposEnvio++;
      registrarAlteracao(ctx, d.entidade, d.codigoErp, d.payload);
    }
    return;
  }

  // Nota nova pode ainda estar sendo digitada: só entra na fila depois de vir igual em duas
  // leituras separadas. O pedido já chega liberado (posição L/M) e não precisa disso.
  if (d.origem === 'NFE' && ctx.cfg.movimentos.estabilidadeNfSeg > 0 && ctx.cfg.modo !== 'simulacao') {
    const hash = hashConteudo(d.payload);
    const naFila = fila.ultimaMensagem(d.entidade, d.codigoErp);
    const jaNaFila = naFila && naFila.operacao === 'upsert' && naFila.hash === hash && !['ENVIADO', 'DESCARTADO'].includes(naFila.estado);
    if (!jaNaFila && !fila.documentoEstavel(d.entidade, d.codigoErp, hash, ctx.cfg.movimentos.estabilidadeNfSeg * 1000)) {
      c.emObservacao++;
      return;
    }
  }

  const r = fila.enfileirar({
    entidade: d.entidade,
    codigoErp: d.codigoErp,
    payload: d.payload,
    linhas: d.linhas,
    prioridade,
    origem: ctx.origem ?? 'leitura',
  });
  if (r === 'novo') c.novos++;
  else if (r === 'atualizado') c.atualizados++;
  else c.semMudanca++;

  // Documento citando cadastro que o conector nunca viu (ex.: cliente criado agora no
  // Winthor): antecipa a leitura de cadastros em vez de esperar o ciclo de 15 min.
  if (r !== 'sem_mudanca' && ctx.anteciparCadastros) {
    const falta = dependenciasDoPayload(d.entidade, d.payload).some((dep) => !fila.conhecido(dep.entidade, dep.chave));
    if (falta) ctx.anteciparCadastros();
  }
}

type Lido = { cab: Linha; itens: Linha[] };

/**
 * Lê cabeçalhos e itens na mesma foto do banco e confere se vieram todos os itens. O que não
 * bater é lido mais uma vez na hora; se continuar, o documento fica retido com o motivo.
 */
async function lerDocumentos(
  ctx: ContextoMovimentos,
  ler: (leitor: LeitorErp, numeros: number[] | null) => Promise<Lido[]>,
  mapear: (l: Lido) => DocumentoMapeado,
): Promise<DocumentoMapeado[]> {
  const docs = (await lerNaMesmaFoto(ctx.oracle, (l) => ler(l, null))).map(mapear);
  const incompletos = docs.filter((d) => d.pendencia?.codigo === 'LEITURA_INCOMPLETA');
  if (!incompletos.length) return docs;
  ctx.log.warn('movimento.leitura_incompleta', { quantidade: incompletos.length, exemplos: incompletos.slice(0, 5).map((d) => d.codigoErp) });
  const denovo = new Map((await lerNaMesmaFoto(ctx.oracle, (l) => ler(l, incompletos.map((d) => d.numero)))).map(mapear).map((d) => [d.codigoErp, d]));
  // Quem não voltou na segunda leitura saiu da lista (ex.: pedido cancelado): fica para o próximo ciclo.
  return docs.flatMap((d) => (d.pendencia?.codigo === 'LEITURA_INCOMPLETA' ? [denovo.get(d.codigoErp)].filter((x) => x !== undefined) : [d]));
}

/** O que o WMS tem deste documento, segundo o conector. */
function conteudoNoWms(fila: Fila, entidade: Entidade, chave: string, hash: string): Record<string, unknown> | undefined {
  const a = fila.listarAcompanhamentoDe(entidade, chave);
  return a?.hash === hash ? a.payload : fila.ultimoPayloadEnviado(entidade, chave);
}

const itensDoConteudo = (p: Record<string, unknown>) => (p.itens as Parameters<typeof mudancasNosItens>[0]) ?? [];
const resumir = (dif: string[]) => `${dif.slice(0, 15).join('; ')}${dif.length > 15 ? ` (+${dif.length - 15})` : ''}`;

/**
 * Pedido alterado no Winthor depois de aceito: pede o cancelamento da versão que está no WMS. A
 * versão nova só é enviada depois do cancelamento aceito (ver reenviarCancelados). Pode ser
 * chamada a cada ciclo: não repete o que já está em andamento.
 */
function substituir(ctx: ContextoMovimentos, chave: string, mudou: string[], c: ContagemMovimentos, cabecalho = false): void {
  const { fila } = ctx;
  const entidade = 'documento_saida' as const;
  const pendencia = (texto: string) => {
    const r = fila.registrarPendencia({ entidade, chave, codigo: 'DOCUMENTO_ALTERADO_APOS_ENVIO', mensagem: `Pedido alterado no Winthor depois de aceito pelo WMS. ${texto} Mudou: ${resumir(mudou)}.` });
    if (r === 'nova') ctx.log.warn('movimento.alterado_apos_envio', { entidade, chave, diferencas: mudou.slice(0, 15) });
  };
  if (!ctx.cfg.movimentos.reenviarAlterados) return pendencia('O WMS continua com a versão anterior; ajuste no WMS ou cancele e reenvie.');

  const recusado = (motivo: string | null) => pendencia(`O WMS não deixou cancelar a versão anterior, e continua com ela. ${motivo ? `${motivo.replace(/\.?$/, '.')} ` : ''}O conector tenta de novo a cada 30 minutos.`);
  const s = fila.ultimaSubstituicao(entidade, chave);
  if (s?.estado === 'QUARENTENA') {
    // Sai da lista de recusados: quem conta a história é a pendência, com as diferenças.
    fila.descartar(s.id, s.erro_codigo ?? 'CANCELAMENTO_RECUSADO', s.erro_mensagem ?? '');
    return recusado(s.erro_mensagem);
  }
  if (s && !['ENVIADO', 'DESCARTADO'].includes(s.estado)) return; // cancelamento a caminho
  if (s?.estado === 'DESCARTADO' && ![ALTERACAO_DESFEITA, NOVA_TENTATIVA_PEDIDA].includes(s.erro_codigo ?? '') && fila.agora() - s.atualizado_em < ESPERA_APOS_RECUSA_MS) return recusado(s.erro_mensagem);

  const r = fila.enfileirarCancelamento({ entidade, codigoErp: chave, motivo: 'Pedido alterado no Winthor. A versão nova será enviada em seguida.', origem: cabecalho ? ORIGEM_SUBSTITUICAO_CABECALHO : ORIGEM_SUBSTITUICAO });
  if (r === 'novo') {
    c.substituidos++;
    ctx.log.info('movimento.substituicao', { chave, mudou: mudou.slice(0, 15) });
  }
}

const ALTERACAO_DESFEITA = 'ALTERACAO_DESFEITA';

/**
 * O Winthor voltou a ser igual ao WMS: o cancelamento que ainda não saiu perde o motivo.
 * `soItens`: quem chamou só comparou os itens, então não desfaz troca pedida pelo cabeçalho.
 */
function desistirDaSubstituicao(fila: Fila, chave: string, soItens = false): void {
  const s = fila.ultimaSubstituicao('documento_saida', chave);
  if (soItens && s?.origem === ORIGEM_SUBSTITUICAO_CABECALHO && s.estado !== 'ENVIADO' && s.erro_codigo !== ALTERACAO_DESFEITA) return;
  if (s && ['PENDENTE', 'RETENTATIVA', 'QUARENTENA'].includes(s.estado)) fila.descartar(s.id, ALTERACAO_DESFEITA, 'O pedido voltou no Winthor ao que o WMS já tinha.');
  fila.resolverPendencia('documento_saida', chave, 'DOCUMENTO_ALTERADO_APOS_ENVIO');
}

/** Cancelados no WMS por causa de alteração: lê o pedido inteiro, já marcado ou não, e envia. */
async function reenviarCancelados(ctx: ContextoMovimentos, numeros: { origem: string; numero: number }[], c: ContagemMovimentos): Promise<void> {
  const s = ctx.cfg.oracle.schema;
  for (const origem of ['PED', 'REQ']) {
    for (const bloco of blocos(numeros.filter((n) => n.origem === origem).map((n) => n.numero))) {
      const docs = await lerDocumentos(ctx, async (leitor, soEstes) => {
        const inn = inNumeros('NUMERO', soEstes ?? bloco);
        const cabs = await leitor.consultar(`SELECT * FROM ${s}.WMS_CLT_PEDIDOS_TODOS WHERE ORIGEM = :origem AND POSICAO IN ('L', 'M') AND ${inn.sql}`, { origem, ...inn.binds });
        if (!cabs.length) return [];
        const itens = await itensPorNumero(ctx, leitor, 'WMS_CLT_PEDIDOS_ITEM', 'NUMERO', 'ORIGEM = :origem', { origem }, cabs.map((l) => Number(l.NUMERO)));
        return cabs.map((cab) => ({ cab, itens: itens.get(Number(cab.NUMERO)) ?? [] }));
      }, (l) => mapearPedido(l.cab, l.itens));
      // Quem não veio saiu de liberado (L ou M): espera voltar.
      ctx.fila.emTransacao(() => {
        for (const d of docs) {
          processarDocumento(ctx, d, c, PRIORIDADE.PEDIDO);
          if (!d.pendencia) ctx.fila.resolverPendencia('documento_saida', d.codigoErp, 'DOCUMENTO_ALTERADO_APOS_ENVIO');
        }
      });
    }
  }
}

/** Mudança numa nota que o WMS já aceitou: uma pessoa decide (ver cabeçalho). */
function registrarAlteracao(ctx: ContextoMovimentos, entidade: Entidade, chave: string, payloadNovo: Record<string, unknown>): void {
  const aceito = ctx.fila.listarAcompanhamentoDe(entidade, chave)?.payload ?? ctx.fila.ultimoPayloadEnviado(entidade, chave);
  const itens = (p: Record<string, unknown> | undefined) =>
    quantidadesPorProduto(((p?.itens as { produto_codigo_erp: string; quantidade: number }[]) ?? []).map((i) => ({ produto: i.produto_codigo_erp, quantidade: i.quantidade })));
  const dif = aceito ? diferencasItens(itens(aceito), itens(payloadNovo), { esperado: 'WMS', encontrado: 'Winthor' }) : [];
  const detalhe = dif.length ? `Itens: ${dif.slice(0, 15).join('; ')}${dif.length > 15 ? ` (+${dif.length - 15})` : ''}.` : 'Mudou o cabeçalho (cliente, rota, valor ou observação), itens iguais.';
  const rotulo = entidade === 'documento_entrada' ? 'NF alterada no Winthor depois de aceita pelo WMS' : 'Documento alterado no Winthor depois de aceito pelo WMS';
  const r = ctx.fila.registrarPendencia({
    entidade, chave, codigo: 'DOCUMENTO_ALTERADO_APOS_ENVIO',
    mensagem: `${rotulo}. O WMS continua com a versão anterior; ajuste no WMS ou cancele e reenvie. ${detalhe}`,
  });
  if (r === 'nova') ctx.log.warn('movimento.alterado_apos_envio', { entidade, chave, diferencas: dif.slice(0, 15) });
}

/** Começa a acompanhar os documentos que o WMS aceitou desde o último ciclo. */
export function sincronizarAcompanhamento(fila: Fila, entidade: Entidade): number {
  let n = 0;
  for (const d of fila.documentosAceitosSemAcompanhamento(entidade)) {
    const o = origemDoCodigo(d.chave);
    if (!o) continue;
    fila.iniciarAcompanhamento({ entidade, chave: d.chave, origem: o.origem, numero: o.numero, payload: d.payload, hash: d.hash });
    n++;
  }
  return n;
}

// ------------------------------------------------------------------ 1. pedidos e requisições novos

export async function lerPedidos(ctx: ContextoMovimentos): Promise<ContagemMovimentos> {
  const c = nova();
  const m = ctx.cfg.movimentos;
  const origens = [m.pedidos ? 'PED' : null, m.requisicoes ? 'REQ' : null].filter(Boolean) as string[];
  if (!m.ativo || origens.length === 0 || !m.dataCorte) return c;
  const s = ctx.cfg.oracle.schema;

  const docs = await lerDocumentos(
    ctx,
    async (leitor, numeros) => {
      const filtro = numeros ? inNumeros('NUMERO', numeros.slice(0, BLOCO_IN)) : { sql: '1 = 1', binds: {} };
      const cabecalhos = await leitor.consultar(
        `SELECT * FROM ${s}.WMS_CLT_PEDIDOS
          WHERE ORIGEM IN (${origens.map((_, i) => `:o${i}`).join(', ')})
            AND DATA_EMISSAO >= TO_DATE(:corte, 'YYYY-MM-DD')
            AND ${filtro.sql}
          ORDER BY PRIORIDADE_WINTHOR, NUMERO`,
        { ...Object.fromEntries(origens.map((o, i) => [`o${i}`, o])), corte: m.dataCorte, ...filtro.binds },
      );
      const lidos: Lido[] = [];
      for (const origem of origens) {
        const doTipo = cabecalhos.filter((l) => l.ORIGEM === origem);
        if (!doTipo.length) continue;
        const itens = await itensPorNumero(ctx, leitor, 'WMS_CLT_PEDIDOS_ITEM', 'NUMERO', 'ORIGEM = :origem', { origem }, doTipo.map((l) => Number(l.NUMERO)));
        for (const cab of doTipo) lidos.push({ cab, itens: itens.get(Number(cab.NUMERO)) ?? [] });
      }
      return lidos;
    },
    (l) => mapearPedido(l.cab, l.itens),
  );
  if (docs.length === 0) return c;
  ctx.fila.emTransacao(() => { for (const d of docs) processarDocumento(ctx, d, c, PRIORIDADE.PEDIDO); });
  if (c.novos || c.retidos || c.alteradosAposEnvio) ctx.log.info('movimento.pedidos', { ...c });
  return c;
}

// ------------------------------------------------------------------ 2. situação dos já conhecidos

export async function acompanharPedidos(ctx: ContextoMovimentos): Promise<ContagemMovimentos> {
  const c = nova();
  if (!ctx.cfg.movimentos.ativo) return c;
  const { fila } = ctx;
  const s = ctx.cfg.oracle.schema;
  sincronizarAcompanhamento(fila, 'documento_saida');
  // Requisição pode nunca chegar a "faturada": o acompanhamento tem prazo.
  for (const o of ['PED', 'REQ']) fila.encerrarAcompanhamentosAntigos(o, DIAS_ACOMPANHAMENTO_SAIDA, `fim do acompanhamento (${DIAS_ACOMPANHAMENTO_SAIDA} dias)`);

  // Aceitos pelo WMS (acompanhamento) + ainda na fila (podem ser cancelados antes de sair).
  const alvos = new Map<string, { origem: string; numero: number; aceito: boolean; ausentes: number; assinatura: string | null; payload?: Record<string, unknown> }>();
  for (const origem of ['PED', 'REQ']) {
    for (const a of fila.listarAcompanhamento(origem)) {
      alvos.set(a.chave, { origem, numero: a.numero, aceito: true, ausentes: a.ausente_ciclos, assinatura: a.assinatura, payload: a.payload });
    }
  }
  for (const d of fila.documentosEmAberto('documento_saida')) {
    const o = origemDoCodigo(d.chave);
    if (o && !alvos.has(d.chave)) alvos.set(d.chave, { origem: o.origem, numero: o.numero, aceito: false, ausentes: 0, assinatura: null });
  }
  if (alvos.size === 0) return c;
  const aguardandoReenvio = fila.aguardandoReenvio('documento_saida');
  const paraReenviar: { origem: string; numero: number }[] = [];

  for (const origem of ['PED', 'REQ']) {
    const daOrigem = [...alvos.entries()].filter(([, a]) => a.origem === origem);
    if (!daOrigem.length) continue;
    const situacao = await itensPorNumero(ctx, ctx.oracle, 'WMS_CLT_PEDIDOS_SITUACAO', 'NUMERO', 'ORIGEM = :origem', { origem }, daOrigem.map(([, a]) => a.numero));

    // Itens só dos que mudaram de assinatura (evita ler itens de todos a cada ciclo).
    const mudaram: number[] = [];
    for (const [chaveDe, a] of daOrigem) {
      const sit = situacao.get(a.numero)?.[0];
      if (sit && a.aceito && Number(sit.CANCELADO) !== 1 && !aguardandoReenvio.has(chaveDe) && String(sit.ASSINATURA_ITENS ?? '') !== (a.assinatura ?? '')) mudaram.push(a.numero);
    }
    const itens = mudaram.length ? await itensPorNumero(ctx, ctx.oracle, 'WMS_CLT_PEDIDOS_ITEM', 'NUMERO', 'ORIGEM = :origem', { origem }, mudaram) : new Map<number, Linha[]>();

    fila.emTransacao(() => {
      for (const [chave, a] of daOrigem) {
        c.lidos++;
        const sit = situacao.get(a.numero)?.[0];
        if (!sit) {
          // Some da view: excluído no Winthor. Confirma em dois ciclos antes de cancelar.
          const ausentes = a.ausentes + 1;
          if (a.aceito) fila.atualizarAcompanhamento('documento_saida', chave, { ausente_ciclos: ausentes });
          if (ausentes >= CICLOS_AUSENTE_PARA_EXCLUIR || !a.aceito) cancelar(ctx, 'documento_saida', chave, 'Documento excluído no Winthor', c);
          continue;
        }
        if (a.ausentes > 0) fila.atualizarAcompanhamento('documento_saida', chave, { ausente_ciclos: 0 });
        if (Number(sit.CANCELADO) === 1) {
          cancelar(ctx, 'documento_saida', chave, origem === 'REQ' ? 'Requisição cancelada no Winthor' : 'Pedido cancelado no Winthor', c);
          continue;
        }
        if (!a.aceito) continue;
        if (String(sit.POSICAO ?? '') === 'F') {
          if (aguardandoReenvio.has(chave)) {
            fila.registrarPendencia({
              entidade: 'documento_saida', chave, codigo: 'PEDIDO_FATURADO_FORA_DO_WMS',
              mensagem: 'O pedido foi alterado e faturado no Winthor antes de a versão nova chegar ao WMS, que está com ele cancelado. Confira a separação e a expedição deste pedido.',
            });
          }
          fila.encerrarAcompanhamento('documento_saida', chave, 'faturado no Winthor');
          continue;
        }
        if (aguardandoReenvio.has(chave)) {
          paraReenviar.push({ origem, numero: a.numero });
          continue;
        }
        const assinatura = String(sit.ASSINATURA_ITENS ?? '');
        if (assinatura === (a.assinatura ?? '')) {
          desistirDaSubstituicao(fila, chave, true);
          continue;
        }
        // Itens e situação são lidas em momentos diferentes: se não batem, decide no próximo ciclo.
        const lidos = itens.get(a.numero) ?? [];
        if (sit.QTD_ITENS != null && Number(sit.QTD_ITENS) !== lidos.length) continue;
        // Assinatura nova (ou a primeira depois do aceite): confere os itens com o que o WMS tem.
        const atuais = (origem === 'PED' ? itensDoPedido(lidos) : consolidarItens(lidos)).itens;
        const dif = mudancasNosItens(itensDoConteudo(a.payload ?? {}), atuais);
        if (dif.length) {
          // Não adota a assinatura nova: se o Winthor voltar ao que o WMS tem, a troca é desfeita.
          c.alteradosAposEnvio++;
          substituir(ctx, chave, dif, c);
        } else {
          desistirDaSubstituicao(fila, chave, true);
          fila.atualizarAcompanhamento('documento_saida', chave, { assinatura });
        }
      }
    });
  }
  if (paraReenviar.length) await reenviarCancelados(ctx, paraReenviar, c);
  if (c.cancelamentos || c.alteradosAposEnvio) ctx.log.info('movimento.situacao', { ...c });
  return c;
}

function cancelar(ctx: ContextoMovimentos, entidade: Entidade, chave: string, motivo: string, c: ContagemMovimentos): void {
  const r = ctx.fila.enfileirarCancelamento({ entidade, codigoErp: chave, motivo, origem: ctx.origem ?? 'leitura' });
  ctx.fila.encerrarAcompanhamento(entidade, chave, motivo);
  ctx.fila.resolverPendencia(entidade, chave);
  if (r !== 'sem_mudanca') {
    c.cancelamentos++;
    ctx.log.info('movimento.cancelamento', { entidade, chave, motivo, resultado: r === 'novo' ? 'cancelamento enviado ao WMS' : 'descartado antes de ir ao WMS' });
  }
}

// ------------------------------------------------------------------ 3. NF de entrada

/**
 * Notas já aceitas pelo WMS e iguais ao Winthor: resumo do cabeçalho e dos itens na última
 * leitura completa. Enquanto o resumo não muda, os itens não são lidos de novo. Fica em memória:
 * depois de reiniciar, a primeira leitura é completa.
 */
const resumosDeNotas = new WeakMap<Fila, Map<string, { resumo: string; hash: string }>>();

export async function lerNfEntrada(ctx: ContextoMovimentos): Promise<ContagemMovimentos> {
  const c = nova();
  const m = ctx.cfg.movimentos;
  if (!m.ativo || !m.nfEntrada || !m.dataCorte) return c;
  const { fila } = ctx;
  const s = ctx.cfg.oracle.schema;
  sincronizarAcompanhamento(fila, 'documento_entrada');
  fila.encerrarAcompanhamentosAntigos('NFE', m.acompanhamentoNfDias, `fim do acompanhamento (${m.acompanhamentoNfDias} dias)`);

  // NFs aceitas que saíram da janela (ou ainda na fila): consulta direta pelo número.
  const acompanhadas = fila.listarAcompanhamento('NFE');
  const emAberto = fila.documentosEmAberto('documento_entrada').map((d) => origemDoCodigo(d.chave)).filter(Boolean) as { numero: number }[];
  const vigiadas = [...new Set([...acompanhadas.map((a) => a.numero), ...emAberto.map((e) => e.numero)])];

  let naJanela = new Set<number>();
  const conhecidos = resumosDeNotas.get(fila) ?? new Map<string, { resumo: string; hash: string }>();
  resumosDeNotas.set(fila, conhecidos);
  const resumos = new Map<string, string>();
  let puladas = 0;
  let canceladas: Linha[] = [];
  let encontradas = new Set<number>();
  const docs = await lerDocumentos(
    ctx,
    async (leitor, numeros) => {
      const itensDe = async (cabs: Linha[]): Promise<Lido[]> => {
        if (!cabs.length) return [];
        const itens = await itensPorNumero(ctx, leitor, 'WMS_CLT_NFENT_ITEM', 'NUMTRANSENT', '', {}, cabs.map((l) => Number(l.NUMTRANSENT)));
        return cabs.map((cab) => ({ cab, itens: itens.get(Number(cab.NUMTRANSENT)) ?? [] }));
      };
      if (numeros) return itensDe([...(await itensPorNumero(ctx, leitor, 'WMS_CLT_NFENT', 'NUMTRANSENT', '', {}, numeros)).values()].flat().filter((l) => Number(l.CANCELADA) !== 1));
      const janela = await leitor.consultar(
        `SELECT * FROM ${s}.WMS_CLT_NFENT
          WHERE DATA_ENTRADA >= GREATEST(TO_DATE(:corte, 'YYYY-MM-DD'), TRUNC(SYSDATE) - :dias)
          ORDER BY DATA_ENTRADA, NUMTRANSENT`,
        { corte: m.dataCorte, dias: m.janelaNfDias },
      );
      naJanela = new Set(janela.map((l) => Number(l.NUMTRANSENT)));
      const fora = vigiadas.filter((n) => !naJanela.has(n));
      const extras = fora.length ? [...(await itensPorNumero(ctx, leitor, 'WMS_CLT_NFENT', 'NUMTRANSENT', '', {}, fora)).values()].flat() : [];
      const cabecalhos = [...janela, ...extras];
      encontradas = new Set(cabecalhos.map((l) => Number(l.NUMTRANSENT)));
      canceladas = cabecalhos.filter((l) => Number(l.CANCELADA) === 1);
      // Fora da janela só interessa o cancelamento; não reenvia nem compara conteúdo.
      return itensDe(janela.filter((l) => {
        if (Number(l.CANCELADA) === 1) return false;
        const chave = String(l.CODIGO_ERP);
        if (l.ASSINATURA_ITENS === undefined || l.ASSINATURA_ITENS === null) return true;
        const resumo = JSON.stringify(l);
        const k = conhecidos.get(chave);
        const reg = k && k.resumo === resumo ? fila.registroDe('documento_entrada', chave) : undefined;
        if (reg && reg.cancelado_em === null && reg.hash === k!.hash) { puladas++; return false; }
        resumos.set(chave, resumo);
        return true;
      }));
    },
    (l) => mapearNfEntrada(l.cab, l.itens),
  );

  fila.emTransacao(() => {
    for (const cab of canceladas) {
      const chave = String(cab.CODIGO_ERP ?? '');
      c.lidos++;
      fila.esquecerObservacao('documento_entrada', chave);
      if (fila.conhecido('documento_entrada', chave)) cancelar(ctx, 'documento_entrada', chave, 'NF cancelada no Winthor', c);
    }
    c.lidos += puladas;
    c.semMudanca += puladas;
    conhecidos.forEach((_v, chave) => { if (!naJanela.has(origemDoCodigo(chave)?.numero ?? -1)) conhecidos.delete(chave); });
    for (const d of docs) {
      processarDocumento(ctx, d, c, PRIORIDADE.NF_ENTRADA);
      const resumo = resumos.get(d.codigoErp);
      const reg = resumo && !d.pendencia ? fila.registroDe(d.entidade, d.codigoErp) : undefined;
      if (reg && reg.cancelado_em === null && reg.hash === hashConteudo(d.payload)) conhecidos.set(d.codigoErp, { resumo: resumo!, hash: reg.hash });
      else conhecidos.delete(d.codigoErp);
    }
    // Acompanhadas que sumiram do Winthor (NF excluída): dois ciclos e cancela.
    for (const a of acompanhadas) {
      if (encontradas.has(a.numero)) {
        if (a.ausente_ciclos > 0) fila.atualizarAcompanhamento('documento_entrada', a.chave, { ausente_ciclos: 0 });
        continue;
      }
      const ausentes = a.ausente_ciclos + 1;
      fila.atualizarAcompanhamento('documento_entrada', a.chave, { ausente_ciclos: ausentes });
      if (ausentes >= CICLOS_AUSENTE_PARA_EXCLUIR) cancelar(ctx, 'documento_entrada', a.chave, 'NF excluída no Winthor', c);
    }
  });
  if (c.novos || c.retidos || c.alteradosAposEnvio || c.cancelamentos) ctx.log.info('movimento.nf_entrada', { ...c });
  return c;
}
