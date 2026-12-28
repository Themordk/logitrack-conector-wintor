/** O conector com as peças do Winthor: acesso ao Oracle, conferência e marcação do pedido. */
import type { ConfigConector } from '../motor/config.js';
import { montarConector as montar, type Conector as ConectorErp, type OpcoesMontagem as Opcoes, type Tarefa as TarefaErp } from '../motor/servico.js';
import { explicarErroOracle } from './diagnostico.js';
import { criarPosDocumento } from './leitores/marcacao.js';
import { FonteOracle, type FonteDados } from './oracle/fonte.js';

export type Tarefa = TarefaErp<FonteDados>;
export type Conector = ConectorErp<FonteDados>;
export type OpcoesMontagem = Partial<Opcoes<FonteDados>>;

export function montarConector(cfg: ConfigConector, op: OpcoesMontagem = {}): Conector {
  return montar<FonteDados>(cfg, {
    abrirOracle: (c, s, l) => FonteOracle.abrir(c, s, l),
    explicarErro: explicarErroOracle,
    criarPosProcessadores(ctx) {
      const pos = criarPosDocumento({ ...ctx, timeoutMs: cfg.api.timeoutMs });
      return { documento_saida: pos, documento_entrada: pos };
    },
    ...op,
  });
}
