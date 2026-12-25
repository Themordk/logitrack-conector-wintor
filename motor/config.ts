/**
 * Configuração do conector (arquivo config/conector.json — sem segredos).
 * Senha do Oracle e API Key ficam cifradas em config/segredos.dat (ver cofre.ts).
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fusoValido } from './fuso.js';

/** Porta da interface local (a do agente de impressão é a 17890). */
export const PORTA_API_LOCAL = 17895;

export interface ConfigConector {
  /** Pasta base da instalação; caminhos relativos partem dela. */
  pastaBase: string;
  caminhoArquivo: string;
  ambiente: 'homologacao' | 'producao';
  /** Fuso da filial (ex.: America/Sao_Paulo). As datas do Winthor são lidas nele, seja qual for o do Windows. */
  fuso: string;
  /** 'simulacao' grava os payloads em arquivo e não envia nada (fila separada). */
  modo: 'normal' | 'simulacao';
  api: {
    urlBase: string;
    timeoutMs: number;
    concorrencia: number;
    proxy: string | null;
  };
  oracle: {
    connectString: string;
    usuario: string;
    schema: string;
    filial: string;
    poolMax: number;
    callTimeoutMs: number;
    /** Só se o banco exigir recursos que o modo Thin não suporta (ex.: Native Network Encryption). */
    modoThick: boolean;
    libDir: string | null;
  };
  fila: {
    arquivo: string;
    retencaoDias: number;
    dependenciaTimeoutHoras: number;
    retentativaMaxHoras: number;
    /** Chave que cifra o conteúdo da fila (protegida como os segredos). */
    arquivoChave: string;
  };
  /** Cópia diária da fila. */
  copias: { pasta: string; manter: number };
  /** Interface usada pelo aplicativo, só neste computador. */
  apiLocal: { porta: number };
  cadastros: { intervaloMin: number };
  /** Fora do horário de trabalho as rotinas podem esperar mais. HH:MM no fuso da filial. */
  expediente: { ativo: boolean; inicio: string; fim: string; intervaloForaMin: number };
  /** Comparação diária entre o ERP e o WMS. `horario` é HH:MM no fuso da filial. */
  conciliacao: { ativa: boolean; horario: string; dias: number; estoque: boolean };
  log: {
    pasta: string;
    nivel: 'debug' | 'info' | 'warn' | 'error';
    retencaoDias: number;
  };
  segredos: { arquivo: string };
  simulacao: { pastaSaida: string };
  /** E4: leitura de pedidos, requisições e NF de entrada. Desligado até ser configurado. */
  movimentos: {
    ativo: boolean;
    /** Só documentos a partir desta data (AAAA-MM-DD) entram no WMS. Obrigatória quando ativo. */
    dataCorte: string | null;
    pedidos: boolean;
    requisicoes: boolean;
    nfEntrada: boolean;
    /** Avisar o WMS da nota fiscal do pedido faturado. */
    notaSaida: boolean;
    /** Nota cancelada com o pedido ainda aberto: espera o novo faturamento antes de avisar o WMS. */
    segurarNotaCancelada: boolean;
    /** Grava LOCALIZACAOPEDIDO = 'WMS' no Winthor depois da conferência com o WMS. */
    marcarPedidos: boolean;
    /** Pedido alterado no Winthor depois de ir ao WMS: cancela lá e envia de novo. Falso = só avisa. */
    reenviarAlterados: boolean;
    intervaloPedidosSeg: number;
    intervaloSituacaoSeg: number;
    intervaloNfSeg: number;
    intervaloNotaSaidaSeg: number;
    /** Nota nova só é enviada depois de vir igual em duas leituras com este intervalo entre elas. */
    estabilidadeNfSeg: number;
    /** NF de entrada: lê as que entraram nos últimos N dias (cobre lançamento retroativo). */
    janelaNfDias: number;
    /** NF de entrada: acompanha cancelamento por N dias depois do envio. */
    acompanhamentoNfDias: number;
  };
}

export class ErroConfig extends Error {
  constructor(public readonly problemas: string[]) {
    super(`Configuração inválida:\n - ${problemas.join('\n - ')}`);
    this.name = 'ErroConfig';
  }
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
}

export function carregarConfig(caminho: string): ConfigConector {
  const caminhoAbs = resolve(caminho);
  let bruto: Json;
  try {
    // O Bloco de Notas pode gravar uma marca invisível (BOM) no começo do arquivo.
    bruto = JSON.parse(readFileSync(caminhoAbs, 'utf8').replace(/^\uFEFF/, '')) as Json;
  } catch (e) {
    throw new ErroConfig([`Não foi possível ler ${caminhoAbs}: ${(e as Error).message}`]);
  }
  // config/conector.json -> pasta base é a pasta acima de "config"
  const pastaBase = resolve(dirname(caminhoAbs), '..');
  return validarConfig(bruto, pastaBase, caminhoAbs);
}

export function validarConfig(bruto: Json, pastaBase: string, caminhoArquivo = ''): ConfigConector {
  const problemas: string[] = [];
  const api = obj(bruto.api);
  const ora = obj(bruto.oracle);
  const fila = obj(bruto.fila);
  const log = obj(bruto.log);
  const seg = obj(bruto.segredos);
  const sim = obj(bruto.simulacao);
  const mov = obj(bruto.movimentos);
  const cop = obj(bruto.copias);
  const loc = obj(bruto.apiLocal);
  const cad = obj(bruto.cadastros);
  const con = obj(bruto.conciliacao);
  const exp = obj(bruto.expediente);

  const texto = (v: unknown, nome: string, padrao?: string): string => {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (padrao !== undefined) return padrao;
    problemas.push(`"${nome}" é obrigatório (texto).`);
    return '';
  };
  const numero = (v: unknown, nome: string, padrao: number, min: number, max: number): number => {
    if (v === undefined || v === null) return padrao;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      problemas.push(`"${nome}" deve ser número entre ${min} e ${max}.`);
      return padrao;
    }
    return v;
  };
  const caminhoRel = (v: unknown, nome: string, padrao: string): string => {
    const t = texto(v, nome, padrao);
    return isAbsolute(t) ? t : resolve(pastaBase, t);
  };

  const ambiente = texto(bruto.ambiente, 'ambiente', 'homologacao');
  if (ambiente !== 'homologacao' && ambiente !== 'producao') problemas.push('"ambiente" deve ser "homologacao" ou "producao".');
  const modo = texto(bruto.modo, 'modo', 'normal');
  if (modo !== 'normal' && modo !== 'simulacao') problemas.push('"modo" deve ser "normal" ou "simulacao".');

  const fuso = texto(bruto.fuso, 'fuso', 'America/Sao_Paulo');
  if (!fusoValido(fuso)) problemas.push('"fuso" deve ser um fuso conhecido (ex.: "America/Sao_Paulo", "America/Manaus").');

  const urlBase = texto(api.urlBase, 'api.urlBase').replace(/\/+$/, '');
  if (urlBase && !/^https:\/\//i.test(urlBase) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(urlBase)) {
    problemas.push('"api.urlBase" deve usar HTTPS.');
  }
  const proxy = typeof api.proxy === 'string' && api.proxy.trim() !== '' ? api.proxy.trim() : null;

  const filial = String(ora.filial ?? '').trim();
  if (!/^\d+$/.test(filial)) problemas.push('"oracle.filial" deve ser o código numérico da filial (ex.: "1").');
  const schema = texto(ora.schema, 'oracle.schema').toUpperCase();
  if (schema && !/^[A-Z][A-Z0-9_$#]{0,127}$/.test(schema)) problemas.push('"oracle.schema" inválido.');
  const nivel = texto(log.nivel, 'log.nivel', 'info');
  if (!['debug', 'info', 'warn', 'error'].includes(nivel)) problemas.push('"log.nivel" deve ser debug, info, warn ou error.');

  const horario = texto(con.horario, 'conciliacao.horario', '03:00');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(horario)) problemas.push('O horário da conciliação deve ser HH:MM, por exemplo 03:00.');

  const inicioExp = texto(exp.inicio, 'expediente.inicio', '06:00');
  const fimExp = texto(exp.fim, 'expediente.fim', '20:00');
  if (![inicioExp, fimExp].every((h) => /^([01]\d|2[0-3]):[0-5]\d$/.test(h))) problemas.push('O horário de trabalho deve ser HH:MM, por exemplo 06:00.');
  else if (inicioExp === fimExp) problemas.push('O início e o fim do horário de trabalho não podem ser iguais.');

  const cfg: ConfigConector = {
    pastaBase,
    caminhoArquivo,
    ambiente: ambiente as ConfigConector['ambiente'],
    modo: modo as ConfigConector['modo'],
    fuso,
    api: {
      urlBase,
      timeoutMs: numero(api.timeoutMs, 'api.timeoutMs', 35_000, 5_000, 120_000),
      concorrencia: numero(api.concorrencia, 'api.concorrencia', 2, 1, 2),
      proxy,
    },
    oracle: {
      connectString: texto(ora.connectString, 'oracle.connectString'),
      usuario: texto(ora.usuario, 'oracle.usuario'),
      schema,
      filial,
      poolMax: numero(ora.poolMax, 'oracle.poolMax', 2, 1, 4),
      callTimeoutMs: numero(ora.callTimeoutMs, 'oracle.callTimeoutMs', 60_000, 5_000, 600_000),
      modoThick: ora.modoThick === true,
      libDir: typeof ora.libDir === 'string' && ora.libDir.trim() !== '' ? ora.libDir.trim() : null,
    },
    fila: {
      arquivo: caminhoRel(fila.arquivo, 'fila.arquivo', modo === 'simulacao' ? 'dados/fila-simulacao.db' : 'dados/fila.db'),
      retencaoDias: numero(fila.retencaoDias, 'fila.retencaoDias', 30, 1, 365),
      dependenciaTimeoutHoras: numero(fila.dependenciaTimeoutHoras, 'fila.dependenciaTimeoutHoras', 2, 0.1, 72),
      retentativaMaxHoras: numero(fila.retentativaMaxHoras, 'fila.retentativaMaxHoras', 24, 1, 168),
      arquivoChave: caminhoRel(fila.arquivoChave, 'fila.arquivoChave', 'config/fila.chave.dat'),
    },
    copias: { pasta: caminhoRel(cop.pasta, 'copias.pasta', 'copias'), manter: numero(cop.manter, 'copias.manter', 7, 1, 60) },
    apiLocal: { porta: numero(loc.porta, 'apiLocal.porta', PORTA_API_LOCAL, 1024, 65535) },
    expediente: { ativo: exp.ativo === true, inicio: inicioExp, fim: fimExp, intervaloForaMin: numero(exp.intervaloForaMin, 'expediente.intervaloForaMin', 15, 1, 240) },
    conciliacao: { ativa: con.ativa !== false, horario, dias: numero(con.dias, 'conciliacao.dias', 3, 1, 30), estoque: con.estoque === true },
    cadastros: { intervaloMin: numero(cad.intervaloMin, 'cadastros.intervaloMin', 15, 5, 1440) },
    log: {
      pasta: caminhoRel(log.pasta, 'log.pasta', 'logs'),
      nivel: nivel as ConfigConector['log']['nivel'],
      retencaoDias: numero(log.retencaoDias, 'log.retencaoDias', 90, 7, 365),
    },
    segredos: { arquivo: caminhoRel(seg.arquivo, 'segredos.arquivo', 'config/segredos.dat') },
    simulacao: { pastaSaida: caminhoRel(sim.pastaSaida, 'simulacao.pastaSaida', 'simulacao') },
    movimentos: {
      ativo: mov.ativo === true,
      dataCorte: typeof mov.dataCorte === 'string' && mov.dataCorte.trim() !== '' ? mov.dataCorte.trim() : null,
      pedidos: mov.pedidos !== false,
      requisicoes: mov.requisicoes !== false,
      nfEntrada: mov.nfEntrada !== false,
      notaSaida: mov.notaSaida !== false,
      segurarNotaCancelada: mov.segurarNotaCancelada !== false,
      marcarPedidos: mov.marcarPedidos !== false,
      reenviarAlterados: mov.reenviarAlterados !== false,
      intervaloPedidosSeg: numero(mov.intervaloPedidosSeg, 'movimentos.intervaloPedidosSeg', 60, 15, 3600),
      intervaloSituacaoSeg: numero(mov.intervaloSituacaoSeg, 'movimentos.intervaloSituacaoSeg', 120, 30, 3600),
      intervaloNfSeg: numero(mov.intervaloNfSeg, 'movimentos.intervaloNfSeg', 120, 30, 3600),
      intervaloNotaSaidaSeg: numero(mov.intervaloNotaSaidaSeg, 'movimentos.intervaloNotaSaidaSeg', 120, 30, 3600),
      estabilidadeNfSeg: numero(mov.estabilidadeNfSeg, 'movimentos.estabilidadeNfSeg', 120, 0, 3600),
      janelaNfDias: numero(mov.janelaNfDias, 'movimentos.janelaNfDias', 7, 1, 60),
      acompanhamentoNfDias: numero(mov.acompanhamentoNfDias, 'movimentos.acompanhamentoNfDias', 30, 1, 180),
    },
  };
  const dc = cfg.movimentos.dataCorte;
  if (dc !== null && !(/^\d{4}-\d{2}-\d{2}$/.test(dc) && !Number.isNaN(Date.parse(`${dc}T00:00:00`)))) {
    problemas.push('"movimentos.dataCorte" deve ser uma data AAAA-MM-DD (ex.: "2027-02-01").');
  }
  if (cfg.movimentos.ativo && dc === null) {
    problemas.push('"movimentos.dataCorte" é obrigatória quando "movimentos.ativo" é true (só entram no WMS documentos a partir dessa data).');
  }

  // A simulação nunca compartilha a fila real: o que foi "enviado" em simulação não pode
  // ser confundido com o que o LogiTrack de fato recebeu.
  if (cfg.modo === 'simulacao' && !/simulacao/i.test(cfg.fila.arquivo)) {
    cfg.fila.arquivo = cfg.fila.arquivo.replace(/(\.db)?$/i, '-simulacao.db');
  }

  if (cfg.oracle.modoThick && !cfg.oracle.libDir) problemas.push('"oracle.libDir" é obrigatório quando "oracle.modoThick" é true.');
  if (problemas.length) throw new ErroConfig(problemas);
  return cfg;
}
