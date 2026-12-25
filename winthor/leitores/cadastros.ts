/**
 * Leitor de cadastros (Etapa E3): lê as views de cadastro do Winthor e coloca na fila o que
 * mudou desde o último envio.
 *
 * Um ciclo completo:
 *   1. tipos de movimento · 2. rotas · 3. grupos · 4. parceiros · 5. embalagens (memória) · 6. produtos
 *
 * - Leitura em blocos de 5.000 linhas; cada bloco é gravado na fila numa transação só.
 * - Só entra na fila o que mudou (impressão digital do conteúdo); o resto é "sem mudança".
 * - Referências cruzadas são conferidas contra o que veio no mesmo ciclo (rota do parceiro,
 *   grupo e fornecedor do produto), para nada ficar esperando um cadastro que não existe.
 * - A ordem de envio é garantida pela fila (dependências lidas do payload).
 */
import type { ConfigConector } from '../../motor/config.js';
import type { Entidade } from '../../motor/contrato.js';
import type { Fila } from '../../motor/fila/fila.js';
import type { Logger } from '../../motor/log.js';
import type { FonteDados, Linha } from '../oracle/fonte.js';
import {
  mapearGrupo,
  mapearParceiro,
  mapearProduto,
  mapearRota,
  mapearTipoMovimento,
  PARCEIRO_INTERNO,
  type Mapeado,
} from './mapa-cadastros.js';

export const TAMANHO_BLOCO = 5_000;

export interface ContagemEntidade {
  lidos: number;
  novos: number;
  atualizados: number;
  semMudanca: number;
  comAviso: number;
}

export type RelatorioCadastros = Partial<Record<Entidade, ContagemEntidade>> & { duracaoMs?: number };

export interface ContextoLeitura {
  fila: Fila;
  oracle: FonteDados;
  log: Logger;
  cfg: Pick<ConfigConector, 'oracle'>;
  origem?: string;
  relogio?: () => number;
}

function novaContagem(): ContagemEntidade {
  return { lidos: 0, novos: 0, atualizados: 0, semMudanca: 0, comAviso: 0 };
}

let ultimoCiclo = 0;

export async function lerCadastros(ctx: ContextoLeitura): Promise<RelatorioCadastros> {
  const inicio = Date.now();
  // Sempre maior que o anterior: duas leituras no mesmo milissegundo não podem se confundir.
  const ciclo = ultimoCiclo = Math.max((ctx.relogio ?? Date.now)(), ultimoCiclo + 1);
  const s = ctx.cfg.oracle.schema;
  const rel: RelatorioCadastros = {};

  const gravar = (itens: Mapeado[]) => {
    ctx.fila.emTransacao(() => {
      for (const m of itens) {
        const c = (rel[m.entidade] ??= novaContagem());
        c.lidos++;
        const r = ctx.fila.enfileirar({ entidade: m.entidade, codigoErp: m.codigoErp, payload: m.payload, origem: ctx.origem ?? 'leitura' });
        if (r === 'novo') c.novos++;
        else if (r === 'atualizado') c.atualizados++;
        else c.semMudanca++;
        if (m.avisos.length) c.comAviso++;
        ctx.fila.registrarAvisos(m.entidade, m.codigoErp, m.avisos, ciclo);
      }
    });
  };

  // 1. Tipos de movimento (lista fixa, poucos registros)
  const tipos = await ctx.oracle.consultar(`SELECT * FROM ${s}.WMS_CLT_TIPOS_MOVIMENTO`);
  gravar(tipos.map(mapearTipoMovimento));

  // 2. Rotas
  const rotas = (await ctx.oracle.consultar(`SELECT * FROM ${s}.WMS_CLT_ROTAS`)).map(mapearRota);
  gravar(rotas);
  const rotasExistentes = new Set(rotas.map((r) => r.codigoErp));

  // 3. Grupos
  const grupos = (await ctx.oracle.consultar(`SELECT * FROM ${s}.WMS_CLT_GRUPOS`)).map(mapearGrupo);
  gravar(grupos);
  const gruposExistentes = new Set(grupos.map((g) => g.codigoErp));

  // 4. Parceiros (em blocos); guarda os códigos para conferir o fornecedor dos produtos
  const parceirosExistentes = new Set<string>();
  await ctx.oracle.emBlocos(`SELECT * FROM ${s}.WMS_CLT_PARCEIROS ORDER BY CODIGO_ERP`, {}, TAMANHO_BLOCO, async (linhas) => {
    const mapeados = linhas.map((l) => mapearParceiro(l, rotasExistentes));
    for (const m of mapeados) parceirosExistentes.add(m.codigoErp);
    gravar(mapeados);
  });
  if (!parceirosExistentes.has(PARCEIRO_INTERNO)) {
    ctx.log.error('cadastros.parceiro_interno_ausente', {
      mensagem: `A view WMS_CLT_PARCEIROS não trouxe ${PARCEIRO_INTERNO} (a filial). Requisições e produtos sem fornecedor vão aguardar até ele existir.`,
    });
  }

  // 5. Embalagens em memória, agrupadas por produto
  const embalagensPorProduto = new Map<number, Linha[]>();
  await ctx.oracle.emBlocos(`SELECT * FROM ${s}.WMS_CLT_EMBALAGENS`, {}, TAMANHO_BLOCO, async (linhas) => {
    for (const e of linhas) {
      const cod = Number(e.CODPROD);
      const lista = embalagensPorProduto.get(cod);
      if (lista) lista.push(e);
      else embalagensPorProduto.set(cod, [e]);
    }
  });

  // 6. Produtos (em blocos)
  await ctx.oracle.emBlocos(`SELECT * FROM ${s}.WMS_CLT_PRODUTOS ORDER BY CODPROD`, {}, TAMANHO_BLOCO, async (linhas) => {
    gravar(linhas.map((l) => mapearProduto(l, embalagensPorProduto.get(Number(l.CODPROD)) ?? [], { gruposExistentes, parceirosExistentes })));
  });

  // Ciclo completo: avisos de registros que sumiram das views deixam de valer.
  for (const e of ['tipo_entrada', 'tipo_saida', 'rota', 'grupo', 'parceiro', 'produto'] as Entidade[]) {
    ctx.fila.encerrarCicloAvisos(e, ciclo);
  }

  rel.duracaoMs = Date.now() - inicio;
  ctx.log.info('cadastros.lidos', { ...rel });
  return rel;
}
