/** Tarefas periódicas registradas no serviço. */
import type { ConfigConector } from '../../motor/config.js';
import type { Tarefa as TarefaErp } from '../../motor/servico.js';
import { conciliarDocumentos, conciliarEstoque } from '../conciliacao.js';
import { exigirViews } from '../conferencia-views.js';
import type { FonteDados } from '../oracle/fonte.js';
import { lerCadastros } from './cadastros.js';
import { lerNotasSaida } from './nota-saida.js';
import { garantirReconstrucao } from './reconstrucao.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos } from './movimentos.js';

type Tarefa = TarefaErp<FonteDados>;
type Contexto = Parameters<Tarefa['executar']>[0];

const exigir = (ctx: Contexto, ...nomes: string[]) => exigirViews(ctx.oracle, ctx.cfg.oracle.schema, nomes.map((n) => `WMS_CLT_${n}`));

/** Cadastros: tipos, rotas, grupos, parceiros e produtos com embalagens. */
export function tarefaCadastros(intervaloMs = 15 * 60_000): Tarefa {
  return {
    nome: 'cadastros',
    titulo: 'Cadastros',
    intervaloMs,
    async executar(ctx) {
      await exigir(ctx, 'TIPOS_MOVIMENTO', 'ROTAS', 'GRUPOS', 'PARCEIROS', 'PRODUTOS', 'EMBALAGENS');
      await lerCadastros({ fila: ctx.fila, oracle: ctx.oracle, log: ctx.log, cfg: ctx.cfg, origem: 'servico' });
    },
  };
}

/** Todas as rotinas da configuração. */
export function tarefasWinthor(cfg: ConfigConector): Tarefa[] {
  return [tarefaCadastros(cfg.cadastros.intervaloMin * 60_000), ...tarefasMovimentos(cfg), ...tarefaConciliacao(cfg)];
}

/** O que esta configuração compara. */
export function tiposConciliacao(cfg: ConfigConector): ('documentos' | 'estoque')[] {
  if (!cfg.conciliacao.ativa || cfg.modo === 'simulacao') return [];
  return [...(cfg.movimentos.ativo && cfg.movimentos.dataCorte !== null ? ['documentos' as const] : []), ...(cfg.conciliacao.estoque ? ['estoque' as const] : [])];
}

/** Comparação diária com o WMS. Na simulação não há o que comparar. */
export function tarefaConciliacao(cfg: ConfigConector): Tarefa[] {
  const k = cfg.conciliacao;
  const tipos = tiposConciliacao(cfg);
  if (!tipos.length) return [];
  return [{
    nome: 'conciliacao', titulo: 'Conciliação com o WMS', intervaloMs: 86_400_000, horario: k.horario,
    async executar(ctx) {
      const c = { fila: ctx.fila, oracle: ctx.oracle, log: ctx.log, cfg: ctx.cfg, transporte: ctx.transporte, parando: ctx.parando };
      // Uma parte com problema não impede a outra.
      const erros: unknown[] = [];
      if (tipos.includes('documentos')) {
        try {
          await exigir(ctx, 'PEDIDOS_TODOS', 'PEDIDOS_ITEM', 'PEDIDOS_SITUACAO', 'NFENT', 'NFENT_ITEM');
          await conciliarDocumentos(c);
        } catch (e) { erros.push(e); }
      }
      if (tipos.includes('estoque') && !ctx.parando()) {
        try {
          await exigir(ctx, 'ESTOQUE');
          await conciliarEstoque(c);
        } catch (e) { erros.push(e); }
      }
      if (erros.length) throw erros[0];
    },
  }];
}

/** Movimentos (E4). Só entram no serviço com "movimentos.ativo": true. */
export function tarefasMovimentos(cfg: ConfigConector): Tarefa[] {
  const m = cfg.movimentos;
  if (!m.ativo) return [];
  const contexto = (ctx: Contexto) => ({
    fila: ctx.fila, oracle: ctx.oracle, log: ctx.log, cfg: ctx.cfg, origem: 'servico',
    anteciparCadastros: () => ctx.anteciparTarefa('cadastros'),
  });
  // Fila nova: primeiro pergunta ao WMS o que já está lá.
  const antes = (ctx: Contexto) => garantirReconstrucao({ fila: ctx.fila, oracle: ctx.oracle, log: ctx.log, cfg: ctx.cfg, transporte: ctx.transporte, parando: ctx.parando, exigirViews: (...nomes) => exigir(ctx, ...nomes) });
  const tarefas: Tarefa[] = [];
  if (m.pedidos || m.requisicoes) {
    tarefas.push({
      nome: 'pedidos', titulo: 'Pedidos e requisições', intervaloMs: m.intervaloPedidosSeg * 1000,
      async executar(ctx) {
        await exigir(ctx, 'PEDIDOS', 'PEDIDOS_ITEM');
        await antes(ctx);
        await lerPedidos(contexto(ctx));
      },
    });
    tarefas.push({
      nome: 'situacao-pedidos', titulo: 'Cancelamento e mudança de pedidos', intervaloMs: m.intervaloSituacaoSeg * 1000,
      async executar(ctx) {
        await exigir(ctx, 'PEDIDOS_SITUACAO', 'PEDIDOS_ITEM', 'PEDIDOS_TODOS');
        await antes(ctx);
        await acompanharPedidos(contexto(ctx));
      },
    });
  }
  if (m.nfEntrada) {
    tarefas.push({
      nome: 'nf-entrada', titulo: 'Notas de entrada', intervaloMs: m.intervaloNfSeg * 1000,
      async executar(ctx) {
        await exigir(ctx, 'NFENT', 'NFENT_ITEM');
        await antes(ctx);
        const c = await lerNfEntrada(contexto(ctx));
        // A segunda leitura de uma nota nova não espera um intervalo longo escolhido pelo cliente.
        const espera = m.estabilidadeNfSeg * 1000 + 1_000;
        if (c.emObservacao > 0 && espera < m.intervaloNfSeg * 1000) ctx.anteciparTarefa('nf-entrada', espera);
      },
    });
  }
  if (m.pedidos && m.notaSaida) {
    tarefas.push({
      nome: 'nota-saida', titulo: 'Notas de saída', intervaloMs: m.intervaloNotaSaidaSeg * 1000,
      async executar(ctx) {
        await exigir(ctx, 'NFSAIDA', 'PEDIDOS_SITUACAO');
        await antes(ctx);
        await lerNotasSaida(contexto(ctx));
      },
    });
  }
  return tarefas;
}
