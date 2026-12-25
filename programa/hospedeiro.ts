/**
 * O processo do serviço: sobe a interface local primeiro e depois o conector.
 *
 * Sem configuração, ou com erro nela, o serviço NÃO cai: fica no ar explicando o que falta e
 * tenta de novo. Assim o aplicativo sempre tem com quem falar.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname } from 'node:path';
import type { Server } from 'node:http';
import { iniciarApiLocal, obterToken, recusa, type Corpo, type Resposta, type Rota } from '../motor/api-local.js';
import { caminhoToken, caminhoTokenAdmin } from '../motor/caminhos.js';
import { carregarConfig, ErroConfig, PORTA_API_LOCAL, type ConfigConector } from '../motor/config.js';
import { ehEntidade, type Entidade } from '../motor/contrato.js';
import { detalharDocumento, listarDocumentos, type GrupoSituacao } from '../motor/fila/consulta.js';
import { situacaoFuso } from '../motor/fuso.js';
import type { Logger } from '../motor/log.js';
import { ErroTrava } from '../motor/trava.js';
import { VERSAO_CONECTOR } from '../motor/versao.js';
import { executarDiagnostico } from '../winthor/diagnostico.js';
import { lerConciliacao, planilhaConciliacao } from '../winthor/conciliacao-tela.js';
import { emPalavras, orientar } from '../winthor/orientacoes.js';
import { agruparPendencias, rotinasDe, tentarDeNovo } from '../winthor/pendencias.js';
import { tarefasWinthor, tiposConciliacao } from '../winthor/leitores/tarefas.js';
import { montarConector, type Conector, type OpcoesMontagem } from '../winthor/montagem.js';
import { executarEmProcesso, type ExecutarPedido } from './assistente.js';
import { rotasConfiguracao } from './configuracao.js';
import { listarAcoes } from './acoes.js';
import { liberarLeitura } from './instalacao.js';

export type Fase = 'aguardando_configuracao' | 'iniciando' | 'rodando' | 'erro';

export interface Hospedeiro {
  porta: number;
  conector(): Conector | null;
  status(): Resposta;
  parar(): Promise<void>;
}

export interface OpcoesHospedeiro {
  caminhoConfig: string;
  /** Pasta dos códigos da interface local (padrão: pasta de dados). */
  pasta: string;
  /** Porta forçada (testes: 0 = livre). */
  porta?: number;
  log: Logger;
  montagem?: OpcoesMontagem;
  novaTentativaMs?: number;
  /** Testes do assistente (padrão: num processo separado). */
  executarPedido?: ExecutarPedido;
}

const modoDe = (c: ConfigConector): string => (c.oracle.modoThick ? `thick:${c.oracle.libDir ?? ''}` : 'thin');

const texto = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

function inicioDoDia(): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export async function hospedar(op: OpcoesHospedeiro): Promise<Hospedeiro> {
  mkdirSync(op.pasta, { recursive: true });
  let fase: Fase = 'iniciando';
  let mensagem = '';
  let cfg: ConfigConector | null = null;
  let conector: Conector | null = null;
  let parado = false;
  /** O driver do Oracle só aceita um modo por processo: trocar exige reiniciar o serviço. */
  let modoOracle: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  let trocando: Promise<void> = Promise.resolve();
  const iniciadoEm = Date.now();
  const novaTentativaMs = op.novaTentativaMs ?? 30_000;

  const subir = async (): Promise<void> => {
    if (parado || conector) return;
    if (timer) clearTimeout(timer);
    timer = null;
    try {
      cfg = null;
      if (!existsSync(op.caminhoConfig)) {
        fase = 'aguardando_configuracao';
        mensagem = 'O conector está instalado e ainda não foi configurado.';
      } else {
        cfg = carregarConfig(op.caminhoConfig);
        if (!existsSync(cfg.segredos.arquivo)) {
          fase = 'aguardando_configuracao';
          mensagem = 'Falta informar a senha do Oracle e a chave de API do WMS.';
        } else {
          modoOracle ??= modoDe(cfg);
          conector = montarConector(cfg, { console: false, tarefas: tarefasWinthor(cfg), ...op.montagem });
          conector.iniciar();
          fase = 'rodando';
          mensagem = conector.filaRecuperada ? 'A fila deste computador estava estragada e foi recuperada da cópia.' : '';
          return;
        }
      }
    } catch (e) {
      const nova = (e as Error).message;
      if (fase !== 'erro' || nova !== mensagem) op.log.error('servico.nao_iniciou', { mensagem: nova });
      fase = e instanceof ErroConfig ? 'aguardando_configuracao' : 'erro';
      mensagem = e instanceof ErroTrava ? `${nova} O serviço tenta de novo sozinho.` : nova;
    }
    if (!parado) timer = setTimeout(() => void trocar(subir), novaTentativaMs);
  };

  /** Uma troca de estado por vez (subir, reiniciar, parar). */
  const trocar = (fn: () => Promise<void>): Promise<void> => (trocando = trocando.then(fn, fn));

  const reiniciar = () => trocar(async () => {
    const antigo = conector;
    conector = null;
    fase = 'iniciando';
    mensagem = '';
    await antigo?.parar();
    await subir();
  });

  const status = (): Resposta => {
    const base = {
      ok: true, versao: VERSAO_CONECTOR, fase, mensagem, computador: hostname(), iniciadoEm,
      ambiente: cfg?.ambiente ?? null, modo: cfg?.modo ?? null, configuracao: op.caminhoConfig,
    };
    if (!conector) return base;
    const f = conector.fila.resumo();
    const soma = (estados: string[]) => f.porEstado.filter((x) => estados.includes(x.estado)).reduce((s, x) => s + x.total, 0);
    const d = conector.despachante;
    const copia = Number(conector.fila.lerMeta('ultima_copia') ?? 0) || null;
    return {
      ...base,
      filial: conector.cfg.oracle.filial,
      movimentosAtivos: conector.cfg.movimentos.ativo,
      oracle: conector.situacaoOracle(),
      wms: {
        conectado: !d.bloqueioChave && !d.suspenso && d.disjuntor.estado === 'FECHADO',
        chaveRecusada: d.bloqueioChave !== null,
        pausadoPorFalha: d.disjuntor.estado !== 'FECHADO',
      },
      vinculo: conector.vinculo(),
      fila: {
        aguardando: soma(['PENDENTE', 'AGUARDANDO_DEP', 'RETENTATIVA', 'ENVIANDO']),
        emQuarentena: soma(['QUARENTENA']),
        pendencias: f.pendencias,
        conferenciasPendentes: f.posPendentes,
        notasEmObservacao: conector.fila.totalEmObservacao(),
        maisAntigaMs: f.maisAntigaPendenteMs,
      },
      hoje: conector.fila.totaisDesde(inicioDoDia()),
      rotinas: conector.rotinas(),
      diferencas: conector.fila.diferencasAbertas(tiposConciliacao(conector.cfg)),
      ultimaCopiaEm: copia,
      fuso: situacaoFuso(conector.cfg.fuso),
    };
  };

  const comConector = (fn: (c: Conector, corpo: Corpo, q: URLSearchParams) => Resposta | Promise<Resposta>): Rota['executar'] =>
    (corpo, q) => (conector ? fn(conector, corpo, q) : recusa(409, 'CONECTOR_PARADO', mensagem || 'O conector ainda está iniciando.'));

  const limite = (q: URLSearchParams) => Math.min(500, Math.max(1, Number(q.get('limite') ?? 100) || 100));

  const pausar = (sim: boolean): Rota => ({
    admin: true,
    executar: comConector((c, corpo) => {
      const nome = texto(corpo.rotina) ?? '';
      if (!c.pausarRotina(nome, sim)) return recusa(404, 'ROTINA_INEXISTENTE', 'Rotina não encontrada.');
      c.fila.registrarOperacao(texto(corpo.usuario) ?? 'administrador', sim ? 'pausar-rotina' : 'retomar-rotina', { rotina: nome });
      return { ok: true, mensagem: sim ? 'Rotina pausada.' : 'Rotina retomada.' };
    }),
  });

  const rotas: Record<string, Rota> = {
    'GET /v1/status': { executar: status },
    'GET /v1/pendencias': {
      executar: comConector((c, _b, q) => ({ ok: true, ...agruparPendencias(c.fila, limite(q)) })),
    },
    'GET /v1/documentos': {
      executar: comConector((c, _b, q) => {
        const grupo = texto(q.get('grupo'));
        return {
          ok: true,
          ...listarDocumentos(c.fila, {
            busca: texto(q.get('busca')), tipo: texto(q.get('tipo')), limite: limite(q),
            grupo: grupo && ['atencao', 'andamento', 'conferido', 'cancelado'].includes(grupo) ? (grupo as GrupoSituacao) : undefined,
          }),
        };
      }),
    },
    'GET /v1/documentos/detalhe': {
      executar: comConector((c, _b, q) => {
        const entidade = q.get('entidade') ?? '';
        const d = ehEntidade(entidade) ? detalharDocumento(c.fila, entidade, q.get('chave') ?? '', 'Winthor', emPalavras) : null;
        if (!d) return recusa(404, 'DOCUMENTO_NAO_ENCONTRADO', 'O conector não conhece este documento.');
        return { ok: true, documento: d, pendencias: agruparPendencias(c.fila, 10, d).grupos };
      }),
    },
    'GET /v1/conciliacao': {
      executar: comConector((c, _b, q) => ({
        ok: true, simulacao: c.cfg.modo === 'simulacao', ligada: c.cfg.conciliacao.ativa, tipos: tiposConciliacao(c.cfg), horario: c.cfg.conciliacao.horario,
        ...lerConciliacao(c.fila, tiposConciliacao(c.cfg), limite(q)),
      })),
    },
    'GET /v1/conciliacao/planilha': {
      executar: comConector((c) => {
        const agora = new Date();
        const p = (n: number) => String(n).padStart(2, '0');
        return { ok: true, nome: `conciliacao-${agora.getFullYear()}-${p(agora.getMonth() + 1)}-${p(agora.getDate())}-${p(agora.getHours())}${p(agora.getMinutes())}.csv`, conteudo: planilhaConciliacao(c.fila, tiposConciliacao(c.cfg)) };
      }),
    },
    // Tentar de novo não muda dado nenhum: qualquer pessoa neste computador pode, e fica registrado.
    'POST /v1/pendencias/tentar': {
      executar: comConector((c, corpo) => {
        const entidade = texto(corpo.entidade);
        const f = { chave: texto(corpo.chave), codigo: texto(corpo.codigo), tipo: texto(corpo.tipo) };
        if (entidade && !ehEntidade(entidade)) return recusa(400, 'ENTIDADE_INVALIDA', 'Tipo de registro desconhecido.');
        if (!(entidade && f.chave) && !f.codigo) return recusa(400, 'FILTRO_VAZIO', 'Escolha o que tentar de novo.');
        const r = tentarDeNovo(c.fila, { ...f, entidade: entidade as Entidade | undefined, usuario: texto(corpo.usuario) ?? 'não informado' });
        // Lê agora, em vez de esperar o próximo ciclo.
        for (const n of rotinasDe(r.entidades)) c.rodarRotina(n);
        return { ok: true, total: r.total, mensagem: r.total === 0 ? 'Nada para tentar de novo.' : r.total === 1 ? 'Tentando de novo agora.' : `Tentando de novo ${r.total} registros.` };
      }),
    },
    'POST /v1/pendencias/resolver': {
      executar: comConector((c, corpo) => {
        const p = { entidade: texto(corpo.entidade) ?? '', chave: texto(corpo.chave) ?? '', codigo: texto(corpo.codigo) ?? '', motivo: texto(corpo.motivo) ?? '', usuario: texto(corpo.usuario) ?? 'não informado' };
        if (p.motivo.length < 5) return recusa(400, 'MOTIVO_VAZIO', 'Escreva o que foi conferido.');
        if (orientar(p.codigo).acao !== 'resolver') return recusa(400, 'NAO_SE_APLICA', 'Esta pendência some sozinha quando a causa é corrigida.');
        if (!c.fila.resolverPendenciaPor(p)) return recusa(404, 'PENDENCIA_INEXISTENTE', 'Esta pendência já foi resolvida.');
        return { ok: true, mensagem: 'Pendência resolvida.' };
      }),
    },
    'POST /v1/rotinas/rodar': {
      executar: comConector((c, corpo) => {
        const r = c.rodarRotina(texto(corpo.rotina) ?? '');
        if (r === 'inexistente') return recusa(404, 'ROTINA_INEXISTENTE', 'Rotina não encontrada.');
        if (r === 'bloqueado') return recusa(409, 'COMPUTADOR_INATIVO', 'Este computador não está ativo no WMS. Veja o motivo no Painel.');
        if (r === 'sem_oracle') return recusa(409, 'ORACLE_INDISPONIVEL', 'O Oracle do Winthor não está respondendo agora.');
        return { ok: true, mensagem: r === 'rodando' ? 'Esta leitura já está rodando.' : 'Leitura iniciada.' };
      }),
    },
    'POST /v1/rotinas/pausar': pausar(true),
    'POST /v1/rotinas/retomar': pausar(false),
    'POST /v1/reprocessar': {
      admin: true,
      executar: comConector((c, corpo) => {
        const entidade = texto(corpo.entidade);
        const f = { entidade, chave: texto(corpo.chave), codigo: texto(corpo.codigo) };
        if (entidade && !ehEntidade(entidade)) return recusa(400, 'ENTIDADE_INVALIDA', 'Tipo de registro desconhecido.');
        if (!f.entidade && !f.chave && !f.codigo && corpo.tudo !== true) return recusa(400, 'FILTRO_VAZIO', 'Escolha o que reprocessar.');
        const usuario = texto(corpo.usuario) ?? 'administrador';
        const fila = c.fila.reprocessar({ ...f, usuario });
        const marcacoes = f.chave || corpo.tudo === true ? c.fila.reavaliarPos({ chave: f.chave, usuario }) : 0;
        return { ok: true, reprocessados: fila, reavaliados: marcacoes, mensagem: `${fila + marcacoes} item(ns) voltaram para a fila.` };
      }),
    },
    'GET /v1/acoes': {
      executar: comConector((c, _b, q) => ({ ok: true, acoes: listarAcoes(c.fila, limite(q), (n) => c.rotinas().find((r) => r.nome === n)?.titulo ?? n) })),
    },
    'POST /v1/copia': { admin: true, executar: comConector((c) => ({ ok: true, arquivo: c.copiarFila() })) },
    'POST /v1/diagnostico': {
      async executar() {
        if (!cfg) return recusa(409, 'SEM_CONFIGURACAO', mensagem);
        return { ok: true, itens: await executarDiagnostico(cfg, { fila: conector?.fila }) };
      },
    },
    'POST /v1/reiniciar': {
      admin: true,
      executar() {
        void reiniciar();
        return { ok: true, mensagem: 'O conector está reiniciando com a configuração nova.' };
      },
    },
  };

  Object.assign(rotas, rotasConfiguracao({
    caminhoConfig: op.caminhoConfig, log: op.log, executar: op.executarPedido ?? executarEmProcesso(),
    aoAplicar(nova, usuario, mudancas) {
      conector?.fila.registrarOperacao(usuario, 'alterar-configuracao', { ambiente: nova.ambiente, modo: nova.modo, esquema: nova.oracle.schema, filial: nova.oracle.filial, mudancas });
      conector?.esquecerRegistro();
      if (modoOracle !== null && modoOracle !== modoDe(nova)) return true;
      void reiniciar();
      return false;
    },
  }));

  const comum = obterToken(caminhoToken(op.pasta));
  const admin = obterToken(caminhoTokenAdmin(op.pasta));
  liberarLeitura(caminhoToken(op.pasta));
  let porta = op.porta;
  if (porta === undefined) {
    // A porta só muda pela configuração; se ela não abrir, vale a padrão.
    try {
      porta = existsSync(op.caminhoConfig) ? carregarConfig(op.caminhoConfig).apiLocal.porta : PORTA_API_LOCAL;
    } catch {
      porta = PORTA_API_LOCAL;
    }
  }
  const api = await iniciarApiLocal({ porta, token: comum.token, tokenAdmin: admin.token, rotas, log: op.log });
  op.log.info('api_local.pronta', { porta: api.porta, usuario: userInfo().username, pasta: dirname(op.caminhoConfig) });
  await trocar(subir);

  const fecharServidor = (s: Server) => new Promise<void>((r) => {
    s.close(() => r());
    s.closeAllConnections();
  });

  return {
    porta: api.porta,
    conector: () => conector,
    status,
    async parar() {
      parado = true;
      if (timer) clearTimeout(timer);
      await fecharServidor(api.servidor);
      await trocar(async () => {
        const c = conector;
        conector = null;
        await c?.parar();
      });
    },
  };
}
