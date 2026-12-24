/** Tarefas periódicas registradas no serviço. */
import type { ConfigConector } from '../../motor/config.js';
import type { Tarefa } from '../../motor/servico.js';
import { lerCadastros } from './cadastros.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos } from './movimentos.js';

/** Cadastros: tipos, rotas, grupos, parceiros e produtos com embalagens. */
export function tarefaCadastros(intervaloMs = 15 * 60_000): Tarefa {
  return {
    nome: 'cadastros',
    intervaloMs,
    async executar(ctx) {
      await lerCadastros({ fila: ctx.fila, oracle: ctx.oracle, log: ctx.log, cfg: ctx.cfg, origem: 'servico' });
    },
  };
}

/** Movimentos (E4). Só entram no serviço com "movimentos.ativo": true. */
export function tarefasMovimentos(cfg: ConfigConector): Tarefa[] {
  const m = cfg.movimentos;
  if (!m.ativo) return [];
  const contexto = (ctx: Parameters<Tarefa['executar']>[0]) => ({
    fila: ctx.fila, oracle: ctx.oracle, log: ctx.log, cfg: ctx.cfg, origem: 'servico',
    anteciparCadastros: () => ctx.anteciparTarefa('cadastros'),
  });
  const tarefas: Tarefa[] = [];
  if (m.pedidos || m.requisicoes) {
    tarefas.push({ nome: 'pedidos', intervaloMs: m.intervaloPedidosSeg * 1000, executar: async (ctx) => void (await lerPedidos(contexto(ctx))) });
    tarefas.push({ nome: 'situacao-pedidos', intervaloMs: m.intervaloSituacaoSeg * 1000, executar: async (ctx) => void (await acompanharPedidos(contexto(ctx))) });
  }
  if (m.nfEntrada) {
    tarefas.push({ nome: 'nf-entrada', intervaloMs: m.intervaloNfSeg * 1000, executar: async (ctx) => void (await lerNfEntrada(contexto(ctx))) });
  }
  return tarefas;
}
