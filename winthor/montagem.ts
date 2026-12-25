/** O conector com as peças do Winthor: acesso ao Oracle, conferência e marcação do pedido. */
import type { ConfigConector } from '../motor/config.js';
import { montarConector as montar, type Conector as ConectorErp, type OpcoesMontagem as Opcoes, type Tarefa as TarefaErp } from '../motor/servico.js';
import { VERSAO_VIEWS } from './oracle/views.js';
import { executarDiagnostico, explicarErroOracle } from './diagnostico.js';
import { criarPosDocumento } from './leitores/marcacao.js';
import { pedirReconstrucao } from './leitores/reconstrucao.js';
import { FonteOracle, type FonteDados } from './oracle/fonte.js';
import { pendenciasDoDocumento, rotinasDe, tentarDeNovo } from './pendencias.js';

export type Tarefa = TarefaErp<FonteDados>;
export type Conector = ConectorErp<FonteDados>;
export type OpcoesMontagem = Partial<Opcoes<FonteDados>>;

export function montarConector(cfg: ConfigConector, op: OpcoesMontagem = {}): Conector {
  const conector = montar<FonteDados>(cfg, {
    abrirOracle: (c, s, l) => FonteOracle.abrir(c, s, l),
    explicarErro: explicarErroOracle,
    criarPosProcessadores(ctx) {
      const pos = criarPosDocumento({ ...ctx, timeoutMs: cfg.api.timeoutMs });
      return { documento_saida: pos, documento_entrada: pos };
    },
    async lerVersaoErp(fonte) {
      const [v] = await fonte.consultar<{ VERSAO: unknown }>(`SELECT VERSAO FROM ${cfg.oracle.schema}.WMS_CLT_VERSAO`, {}, 1).catch(() => []);
      return { versao_views: v?.VERSAO ? String(v.VERSAO) : null, versao_views_pedida: VERSAO_VIEWS };
    },
    acoesADistancia: {
      async diagnostico(_a, c) {
        const itens = await executarDiagnostico(cfg, { fila: c.fila });
        const ruins = itens.filter((i) => i.situacao !== 'OK');
        const linhas = ruins.map((i) => `${i.situacao === 'FALHA' ? 'Com problema' : 'Atenção'} · ${i.item}: ${i.detalhe}`);
        return { ok: true, detalhe: [ruins.length ? `${itens.length - ruins.length} de ${itens.length} itens certos.` : `Os ${itens.length} itens conferidos estão certos.`, ...linhas].join('\n') };
      },
      async tentar_de_novo(a, c) {
        const alvos = pendenciasDoDocumento(c.fila, a.documento ?? '');
        if (!alvos.length) return { ok: false, detalhe: `Nenhuma pendência aberta para ${a.documento ?? 'este documento'}.` };
        const entidades = new Set(alvos.flatMap((x) => [...tentarDeNovo(c.fila, { ...x, usuario: 'pedido feito no WMS' }).entidades]));
        for (const n of rotinasDe(entidades)) c.rodarRotina(n);
        return { ok: true, detalhe: `${a.documento} voltou para a fila.` };
      },
    },
    ...op,
  });
  if (conector.filaRecuperada) pedirReconstrucao(conector.fila);
  return conector;
}
