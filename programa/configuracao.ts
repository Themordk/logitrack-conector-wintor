/**
 * Rotas do assistente de configuração (tela "Configurações" do aplicativo).
 *
 * Quem está na tela pode testar; só um administrador do Windows aplica. O aplicativo manda os
 * dados uma vez, o serviço guarda um rascunho EM MEMÓRIA com um código que vale 10 minutos, e
 * o comando "confirmar-configuracao", aberto com permissão de administrador, manda aplicar
 * aquele código. Assim a senha nunca passa por linha de comando nem por arquivo aberto.
 *
 * Senha e chave guardadas nunca voltam para a tela, e só são reaproveitadas no MESMO destino:
 * se o servidor, o usuário ou o endereço do WMS mudou, é preciso digitar de novo. Sem isso,
 * qualquer pessoa no computador poderia mandar a senha guardada para um servidor dela.
 *
 * A pasta do Oracle Instant Client também pede administrador antes do primeiro teste: o serviço
 * carrega um programa (oci.dll) dela, com a conta dele.
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { recusa, type Corpo, type Resposta, type Rota } from '../motor/api-local.js';
import { gravarSegredos, lerSegredos, type Segredos } from '../motor/cofre.js';
import { ErroConfig, validarConfig } from '../motor/config.js';
import type { Logger } from '../motor/log.js';
import { relatorioViews } from '../winthor/conferencia-views.js';
import { explicarErroOracle } from '../winthor/oracle/erros.js';
import { lerScript, preencherScript, SCRIPTS_SQL } from '../winthor/sql.js';
import { compararConfiguracao, type Mudanca } from './acoes.js';
import {
  ErroPreenchimento, enderecosOracle, juntarConfiguracao, lerDadosOracle, lerDadosWms, procurarInstantClient, proxySemSenha, separarEndereco, URL_PRODUCAO,
  type ExecutarPedido, type ResultadoOracle, type ResultadoViews, type ResultadoWms,
} from './assistente.js';

type Json = Record<string, any>;

class ErroPastaNaoLiberada extends Error {}

const VALIDADE_MS = 10 * 60_000;

export interface OpcoesConfiguracao {
  caminhoConfig: string;
  log: Logger;
  executar: ExecutarPedido;
  /** Chamado depois de gravar. Devolve true quando o serviço do Windows precisa ser reiniciado. */
  aoAplicar(nova: ReturnType<typeof validarConfig>, usuario: string, mudancas: Mudanca[]): boolean;
}

type Rascunho = { venceEm: number } & ({ bruta: Json; segredos: Segredos } | { pasta: string });

export function rotasConfiguracao(op: OpcoesConfiguracao): Record<string, Rota> {
  const pastaBase = resolve(dirname(op.caminhoConfig), '..');
  const rascunhos = new Map<string, Rascunho>();
  const pastasLiberadas = new Set<string>();
  let testando = false;

  const guardarRascunho = (r: { bruta: Json; segredos: Segredos } | { pasta: string }): string => {
    const agora = Date.now();
    for (const [id, x] of rascunhos) if (x.venceEm < agora) rascunhos.delete(id);
    if (rascunhos.size >= 5) rascunhos.delete(rascunhos.keys().next().value!);
    const id = randomBytes(16).toString('hex');
    rascunhos.set(id, { ...r, venceEm: agora + VALIDADE_MS });
    return id;
  };

  const lerBruta = (): Json => {
    try {
      return JSON.parse(readFileSync(op.caminhoConfig, 'utf8').replace(/^\uFEFF/, '')) as Json;
    } catch {
      return {};
    }
  };
  const arquivoSegredos = (bruta: Json): string => resolve(pastaBase, typeof bruta.segredos?.arquivo === 'string' ? bruta.segredos.arquivo : 'config/segredos.dat');
  const guardados = (bruta: Json): Segredos | null => {
    try {
      return lerSegredos(arquivoSegredos(bruta));
    } catch {
      return null;
    }
  };

  /** Senha digitada, ou a guardada quando o banco e o usuário são os mesmos. */
  const senhaPara = (v: unknown): string => {
    const o = lerDadosOracle(v);
    if (o.senha) return o.senha;
    const bruta = lerBruta();
    const mesmo = enderecosOracle(o).includes(String(bruta.oracle?.connectString ?? '')) && String(bruta.oracle?.usuario ?? '').toUpperCase() === o.usuario.toUpperCase();
    const senha = mesmo ? guardados(bruta)?.oracleSenha : undefined;
    if (!senha) throw new ErroPreenchimento('Digite a senha do banco.');
    return senha;
  };
  const exigirPastaLiberada = (o: { modoThick: boolean; libDir: string }): void => {
    if (!o.modoThick || pastasLiberadas.has(o.libDir.toLowerCase())) return;
    if (String(lerBruta().oracle?.libDir ?? '').toLowerCase() === o.libDir.toLowerCase()) return;
    throw new ErroPastaNaoLiberada();
  };
  const chavePara = (v: unknown, obrigatoria: boolean): string => {
    const w = lerDadosWms(v);
    if (w.chave) return w.chave;
    const bruta = lerBruta();
    const mesmo = String(bruta.api?.urlBase ?? '').replace(/\/+$/, '') === w.urlBase && (proxySemSenha(bruta.api?.proxy) ?? '') === w.proxy;
    const chave = mesmo ? (guardados(bruta)?.apiKey ?? '') : '';
    if (!chave && obrigatoria) throw new ErroPreenchimento('Digite a chave de API do WMS.');
    return chave;
  };

  /** Erro de preenchimento vira aviso na tela; um teste por vez. */
  const rota = (fn: (corpo: Corpo) => Promise<Resposta> | Resposta, teste = false): Rota['executar'] => async (corpo) => {
    if (teste && testando) return recusa(409, 'TESTE_EM_ANDAMENTO', 'Já há um teste em andamento. Aguarde terminar.');
    if (teste) testando = true;
    try {
      return await fn(corpo);
    } catch (e) {
      if (e instanceof ErroPastaNaoLiberada) return recusa(403, 'PASTA_NAO_LIBERADA', 'Um administrador do Windows precisa liberar a pasta do Instant Client antes do teste.');
      if (e instanceof ErroPreenchimento) return recusa(400, 'PREENCHIMENTO', e.message);
      if (e instanceof ErroConfig) return recusa(400, 'PREENCHIMENTO', e.problemas.join(' '));
      const mensagem = explicarErroOracle((e as Error).message.replace(/^Erro: /, ''));
      op.log.error('configuracao.falhou', { mensagem });
      return recusa(500, 'FALHA_NO_TESTE', `Não foi possível concluir. ${mensagem}`);
    } finally {
      if (teste) testando = false;
    }
  };

  return {
    'GET /v1/configuracao': {
      executar() {
        const b = lerBruta();
        const s = guardados(b);
        const existe = existsSync(op.caminhoConfig);
        const m = b.movimentos ?? {};
        return {
          ok: true, existe, temSenha: !!s?.oracleSenha, temChave: !!s?.apiKey, urlProducao: URL_PRODUCAO, instantClient: procurarInstantClient(),
          dados: {
            oracle: {
              ...separarEndereco(String(b.oracle?.connectString ?? '')), connectString: b.oracle?.connectString ?? '', usuario: b.oracle?.usuario ?? 'LOGITRACK_CONECTOR', senha: '',
              schema: b.oracle?.schema ?? '', filial: b.oracle?.filial ?? '', modoThick: b.oracle?.modoThick === true, libDir: b.oracle?.libDir ?? '',
            },
            wms: { ambiente: b.ambiente ?? 'producao', urlBase: b.api?.urlBase ?? URL_PRODUCAO, chave: '', proxy: proxySemSenha(b.api?.proxy) ?? '' },
            modo: b.modo ?? (existe ? 'normal' : 'simulacao'),
            fuso: b.fuso ?? 'America/Sao_Paulo',
            movimentos: {
              ativo: m.ativo === true, dataCorte: m.dataCorte ?? '', intervaloPedidosSeg: m.intervaloPedidosSeg ?? 60,
              intervaloSituacaoSeg: m.intervaloSituacaoSeg ?? 120, intervaloNfSeg: m.intervaloNfSeg ?? 120, intervaloNotaSaidaSeg: m.intervaloNotaSaidaSeg ?? 120,
            },
            cadastros: { intervaloMin: b.cadastros?.intervaloMin ?? 15 },
            expediente: { ativo: b.expediente?.ativo === true, inicio: b.expediente?.inicio ?? '06:00', fim: b.expediente?.fim ?? '20:00', intervaloForaMin: b.expediente?.intervaloForaMin ?? 15 },
            conciliacao: { ativa: b.conciliacao?.ativa !== false, horario: b.conciliacao?.horario ?? '03:00', dias: b.conciliacao?.dias ?? 3, estoque: b.conciliacao?.estoque === true },
          },
        };
      },
    },

    'POST /v1/configuracao/testar-oracle': {
      executar: rota(async (corpo) => {
        const dados = lerDadosOracle(corpo.oracle);
        exigirPastaLiberada(dados);
        const r = await op.executar<ResultadoOracle>({ acao: 'oracle', dados: { ...dados, senha: '' }, senha: senhaPara(corpo.oracle) });
        op.log.info('configuracao.teste_oracle', { servidor: dados.servidor, usuario: dados.usuario, conectado: r.conectado, codigo: r.codigo });
        return { ok: true, resultado: r };
      }, true),
    },

    'POST /v1/configuracao/conferir-views': {
      executar: rota(async (corpo) => {
        const e = (corpo.oracle ?? {}) as Json;
        const dados = lerDadosOracle(e);
        exigirPastaLiberada(dados);
        const senha = senhaPara(e);
        const esquema = String(e.schema ?? '').trim().toUpperCase();
        if (!esquema) throw new ErroPreenchimento('Informe o esquema do Winthor.');
        const possiveis = enderecosOracle(dados);
        const filial = String(e.filial ?? '').trim();
        const { oracle } = validarConfig({
          api: { urlBase: 'https://nao-usado' },
          oracle: { connectString: possiveis.includes(e.connectString) ? e.connectString : possiveis[0], usuario: dados.usuario, schema: esquema, filial: filial || '1', modoThick: dados.modoThick, libDir: dados.libDir || null },
        }, pastaBase);
        const r = await op.executar<ResultadoViews>({ acao: 'views', oracle, senha });
        op.log.info('configuracao.conferencia_views', { esquema, prontas: r.views.filter((v) => v.situacao === 'ok').length, total: r.views.length });
        return { ok: true, resultado: r, relatorio: relatorioViews(r, { esquema, filial, usuario: dados.usuario, servidor: dados.servidor }) };
      }, true),
    },

    'POST /v1/configuracao/testar-wms': {
      executar: rota(async (corpo) => {
        const dados = lerDadosWms(corpo.wms);
        const r = await op.executar<ResultadoWms>({ acao: 'wms', dados: { ...dados, chave: '' }, chave: chavePara(corpo.wms, true) });
        op.log.info('configuracao.teste_wms', { ambiente: dados.ambiente, conectado: r.conectado, codigo: r.codigo });
        return { ok: true, resultado: r };
      }, true),
    },

    /** Os scripts com o esquema e a filial do cliente, para o responsável pelo banco. */
    'POST /v1/configuracao/scripts': {
      executar: rota((corpo) => {
        const esquema = String(corpo.esquema ?? '').trim();
        const filial = String(corpo.filial ?? '').trim();
        if (!esquema) throw new ErroPreenchimento('Informe o esquema do Winthor.');
        if (!/^\d+$/.test(filial)) throw new ErroPreenchimento('Informe o número da filial antes de gerar os scripts.');
        return { ok: true, arquivos: SCRIPTS_SQL.map((nome) => ({ nome, conteudo: preencherScript(lerScript(nome), { esquema, filial }) })) };
      }),
    },

    'POST /v1/configuracao/preparar': {
      executar: rota((corpo) => {
        const dados = (corpo.dados ?? {}) as Json;
        const bruta = juntarConfiguracao(lerBruta(), dados);
        const cfg = validarConfig(bruta, pastaBase, op.caminhoConfig);
        const segredos = { oracleSenha: senhaPara(dados.oracle), apiKey: chavePara(dados.wms, cfg.modo === 'normal') };
        return { ok: true, id: guardarRascunho({ bruta, segredos }) };
      }),
    },

    'POST /v1/configuracao/preparar-pasta': {
      executar: rota((corpo) => {
        const pasta = String(corpo.libDir ?? '').trim();
        if (!isAbsolute(pasta)) throw new ErroPreenchimento('Informe a pasta completa do Oracle Instant Client.');
        return { ok: true, id: guardarRascunho({ pasta }) };
      }),
    },

    'POST /v1/configuracao/aplicar': {
      admin: true,
      executar: rota((corpo) => {
        const id = String(corpo.id ?? '');
        const r = rascunhos.get(id);
        rascunhos.delete(id);
        if (!r || r.venceEm < Date.now()) return recusa(404, 'RASCUNHO_VENCIDO', 'O pedido de configuração venceu. Clique em Salvar de novo.');
        if ('pasta' in r) {
          pastasLiberadas.add(r.pasta.toLowerCase());
          return { ok: true, reiniciarServico: false, mensagem: 'Pasta liberada.' };
        }
        const cfg = validarConfig(r.bruta, pastaBase, op.caminhoConfig);
        const usuario = String(corpo.usuario ?? 'administrador');
        const antes = lerBruta();
        const s = guardados(antes);
        const mudancas = compararConfiguracao(antes, r.bruta, { senha: !!s && s.oracleSenha !== r.segredos.oracleSenha, chave: !!s && s.apiKey !== r.segredos.apiKey });
        gravar(cfg.segredos.arquivo, r);
        op.log.info('configuracao.aplicada', { usuario, ambiente: cfg.ambiente, modo: cfg.modo, servidor: cfg.oracle.connectString, esquema: cfg.oracle.schema, filial: cfg.oracle.filial, mudancas: mudancas.map((m) => m.campo) });
        return { ok: true, reiniciarServico: op.aoAplicar(cfg, usuario, mudancas), mensagem: 'Configuração gravada.' };
      }),
    },
  };

  /** Guarda a versão anterior de cada arquivo; se o segundo falhar, o primeiro volta. */
  function gravar(arqSegredos: string, r: { bruta: Json; segredos: Segredos }): void {
    mkdirSync(dirname(op.caminhoConfig), { recursive: true });
    const anterior = `${arqSegredos}.anterior`;
    const tinha = existsSync(arqSegredos);
    if (tinha) copyFileSync(arqSegredos, anterior);
    const { avisos } = gravarSegredos(arqSegredos, r.segredos);
    for (const mensagem of avisos) op.log.warn('configuracao.cofre', { mensagem });
    try {
      const novo = `${op.caminhoConfig}.novo`;
      writeFileSync(novo, JSON.stringify(r.bruta, null, 2) + '\n', 'utf8');
      if (existsSync(op.caminhoConfig)) copyFileSync(op.caminhoConfig, `${op.caminhoConfig}.anterior`);
      renameSync(novo, op.caminhoConfig);
    } catch (e) {
      if (tinha) copyFileSync(anterior, arqSegredos);
      throw new Error(`não foi possível gravar ${basename(op.caminhoConfig)}: ${(e as Error).message}`);
    }
  }
}
