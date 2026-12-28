/**
 * Assistente de configuração: o que o aplicativo pede ao serviço para configurar o conector
 * sem editar arquivo.
 *
 * Os testes rodam com a conta do SERVIÇO, e não com a de quem está na tela: se passar aqui,
 * passa na integração. Rodam num processo separado, porque o driver do Oracle só aceita um
 * modo (direto ou Instant Client) por processo, e o assistente precisa poder tentar os dois.
 *
 * Senha e chave chegam pela interface local, vão para o processo de teste pela entrada padrão
 * e nunca aparecem em linha de comando, arquivo ou log.
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { EMPACOTADO } from '../motor/caminhos.js';
import { validarConfig } from '../motor/config.js';
import { CAMINHO_SAUDE, CAMINHO_TESTE_CHAVE } from '../motor/contrato.js';
import { HttpTransporte } from '../motor/envio/transporte.js';
import { loggerSilencioso } from '../motor/log.js';
import { conferirViews, type ConferenciaViews } from '../winthor/conferencia-views.js';
import { explicarErroOracle } from '../winthor/oracle/erros.js';
import { FonteOracle, type FonteDados } from '../winthor/oracle/fonte.js';

/** Endereço da API do WMS em produção (já público no agente de impressão). */
export const URL_PRODUCAO = 'https://dcpmykhxysvxnpgmlyli.supabase.co/functions/v1/integration-gateway';

type Json = Record<string, any>;

/** O arquivo de configuração pode ter um proxy com usuário e senha; a tela mostra sem eles. */
export const proxySemSenha = (v: unknown): string | null => (typeof v === 'string' && v ? v.replace(/\/\/[^/@]*@/, '//') : null);

/** Erro de preenchimento: a mensagem vai direto para a tela. */
export class ErroPreenchimento extends Error {}

// ------------------------------------------------------------------ dados da tela

export interface DadosOracle {
  servidor: string;
  porta: number;
  servico: string;
  usuario: string;
  /** Vazia = manter a que já está guardada (só se servidor e usuário não mudaram). */
  senha: string;
  modoThick: boolean;
  libDir: string;
}

export interface DadosWms {
  ambiente: 'homologacao' | 'producao';
  urlBase: string;
  chave: string;
  proxy: string;
}

const txt = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export function lerDadosOracle(v: unknown): DadosOracle {
  const o = (v ?? {}) as Json;
  const d: DadosOracle = {
    servidor: txt(o.servidor), porta: Number(o.porta ?? 1521), servico: txt(o.servico), usuario: txt(o.usuario),
    senha: typeof o.senha === 'string' ? o.senha : '', modoThick: o.modoThick === true, libDir: txt(o.libDir),
  };
  if (!d.servidor) throw new ErroPreenchimento('Informe o servidor do banco.');
  if (!d.usuario) throw new ErroPreenchimento('Informe o usuário do banco.');
  if (!enderecoCompleto(d.servidor)) {
    if (!/^[A-Za-z0-9._-]+$/.test(d.servidor)) throw new ErroPreenchimento('O servidor deve ser um nome ou IP, sem espaços.');
    if (!Number.isInteger(d.porta) || d.porta < 1 || d.porta > 65535) throw new ErroPreenchimento('A porta deve ser um número entre 1 e 65535.');
    if (!/^[A-Za-z0-9._$#-]+$/.test(d.servico)) throw new ErroPreenchimento('Informe o nome do serviço do Oracle.');
  }
  if (d.modoThick && !d.libDir) throw new ErroPreenchimento('Informe a pasta do Oracle Instant Client.');
  return d;
}

/** Quem conhece o endereço completo do Oracle pode colar no campo do servidor. */
const enderecoCompleto = (servidor: string): boolean => /[(/]/.test(servidor);

/** Endereços a tentar, em ordem: nome do serviço e, se o servidor não conhecer, SID (bancos antigos). */
export function enderecosOracle(d: Pick<DadosOracle, 'servidor' | 'porta' | 'servico'>): string[] {
  if (enderecoCompleto(d.servidor)) return [d.servidor];
  return [
    `${d.servidor}:${d.porta}/${d.servico}`,
    `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${d.servidor})(PORT=${d.porta}))(CONNECT_DATA=(SID=${d.servico})))`,
  ];
}

/** O caminho inverso: da configuração gravada para os campos da tela. */
export function separarEndereco(connectString: string): { servidor: string; porta: number; servico: string } {
  const simples = /^([A-Za-z0-9._-]+)(?::(\d+))?\/([A-Za-z0-9._$#-]+)$/.exec(connectString);
  if (simples) return { servidor: simples[1]!, porta: Number(simples[2] ?? 1521), servico: simples[3]! };
  const sid = /^\(DESCRIPTION=\(ADDRESS=\(PROTOCOL=TCP\)\(HOST=([^()]+)\)\(PORT=(\d+)\)\)\(CONNECT_DATA=\(SID=([^()]+)\)\)\)$/.exec(connectString);
  if (sid) return { servidor: sid[1]!, porta: Number(sid[2]), servico: sid[3]! };
  return { servidor: connectString, porta: 1521, servico: '' };
}

export function lerDadosWms(v: unknown): DadosWms {
  const o = (v ?? {}) as Json;
  const d: DadosWms = { ambiente: o.ambiente === 'producao' ? 'producao' : 'homologacao', urlBase: txt(o.urlBase).replace(/\/+$/, ''), chave: txt(o.chave), proxy: txt(o.proxy) };
  if (!/^https:\/\/[^\s/]+/i.test(d.urlBase) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(d.urlBase)) throw new ErroPreenchimento('O endereço do WMS deve começar com https://');
  if (d.ambiente === 'homologacao' && new URL(d.urlBase).host === new URL(URL_PRODUCAO).host) {
    throw new ErroPreenchimento('Este é o endereço de produção, e o ambiente escolhido é homologação. Corrija um dos dois.');
  }
  if (d.proxy && !/^https?:\/\/[^\s@]+$/i.test(d.proxy)) throw new ErroPreenchimento('O proxy deve ser no formato http://servidor:porta, sem usuário e senha.');
  return d;
}

// ------------------------------------------------------------------ Instant Client

/** true = 64 bits, false = outra arquitetura, null = não é um programa do Windows. */
export function dll64Bits(caminho: string): boolean | null {
  let fd: number | null = null;
  try {
    fd = openSync(caminho, 'r');
    const b = Buffer.alloc(4096);
    const lidos = readSync(fd, b, 0, b.length, 0);
    if (lidos < 64 || b.toString('latin1', 0, 2) !== 'MZ') return null;
    const pe = b.readUInt32LE(0x3c);
    if (pe + 6 > lidos || b.toString('latin1', pe, pe + 4) !== 'PE\0\0') return null;
    return b.readUInt16LE(pe + 4) === 0x8664;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Pastas com o Oracle Instant Client de 64 bits. Os computadores do Winthor costumam ter o de
 * 32 bits, que não serve: por isso confere o arquivo, e não só o nome.
 */
export function procurarInstantClient(raizes = ['C:\\', 'C:\\oracle', 'C:\\app', 'C:\\Program Files\\Oracle'], doSistema = [process.env.ORACLE_HOME, ...(process.env.PATH ?? '').split(';')]): string[] {
  const candidatas: string[] = [];
  for (const r of raizes) {
    try {
      for (const d of readdirSync(r, { withFileTypes: true })) if (d.isDirectory() && /instant_?client/i.test(d.name)) candidatas.push(join(r, d.name));
    } catch {
      // pasta não existe
    }
  }
  for (const p of doSistema) if (p) candidatas.push(p, join(p, 'bin'));
  return [...new Set(candidatas)].filter((p) => dll64Bits(join(p, 'oci.dll')) === true);
}

// ------------------------------------------------------------------ teste do Oracle

export interface EsquemaEncontrado {
  nome: string;
  filiais: { codigo: string; nome: string }[];
  /** Tem alguma view WMS_CLT_*. */
  temViews: boolean;
}

export interface ResultadoOracle {
  conectado: boolean;
  codigo?: 'SENHA' | 'SENHA_FORMATO_ANTIGO' | 'INSTANT_CLIENT' | 'SERVIDOR' | 'SERVICO' | 'OUTRO';
  mensagem: string;
  /** Endereço que funcionou. */
  connectString?: string;
  versao?: string;
  /** SYSTEM ou SYS: funciona, mas não deve ir para produção. */
  usuarioAdministrador?: boolean;
  esquemas?: EsquemaEncontrado[];
}

export type AbrirOracle = (cfg: ReturnType<typeof validarConfig>['oracle'], senha: string) => Promise<FonteDados>;
const abrirDeVerdade: AbrirOracle = (c, s) => FonteOracle.abrir(c, s, loggerSilencioso);

function codigoDoErro(m: string): ResultadoOracle['codigo'] {
  if (/NJS-116|NJS-138|NJS-533/.test(m)) return 'SENHA_FORMATO_ANTIGO';
  if (/DPI-1047|DPI-1072/.test(m)) return 'INSTANT_CLIENT';
  if (/ORA-(01017|28000|28001|01005)/.test(m)) return 'SENHA';
  if (/ORA-(12514|12505)|NJS-(517|518|519)/.test(m)) return 'SERVICO';
  if (/ORA-(12541|12170|12545|12543)|NJS-(503|510|511|500|501)|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOST/.test(m)) return 'SERVIDOR';
  return 'OUTRO';
}

const MENSAGENS: Partial<Record<NonNullable<ResultadoOracle['codigo']>, string>> = {
  SENHA_FORMATO_ANTIGO: 'O servidor respondeu, mas este banco usa um formato antigo de senha. Para ele, o conector precisa do Oracle Instant Client de 64 bits.',
  SERVICO: 'O servidor respondeu, mas não conhece este nome de serviço. Confira com o responsável pelo banco.',
};

export async function testarOracle(d: DadosOracle, senha: string, abrir: AbrirOracle = abrirDeVerdade): Promise<ResultadoOracle> {
  if (d.modoThick) {
    const dll = join(d.libDir, 'oci.dll');
    const bits = process.platform === 'win32' ? dll64Bits(dll) : true;
    if (bits === null) return { conectado: false, codigo: 'INSTANT_CLIENT', mensagem: `O conector não encontrou o arquivo oci.dll em ${d.libDir}. Use uma pasta fora dos documentos do usuário, por exemplo C:\\oracle\\instantclient_19_32.` };
    if (!bits) return { conectado: false, codigo: 'INSTANT_CLIENT', mensagem: 'Este Instant Client é de 32 bits. O conector precisa do de 64 bits (x64).' };
  }
  let ultimo = '';
  for (const connectString of enderecosOracle(d)) {
    const cfg = { connectString, usuario: d.usuario, schema: 'X', filial: '1', poolMax: 1, callTimeoutMs: 30_000, modoThick: d.modoThick, libDir: d.libDir || null };
    let fonte: FonteDados;
    try {
      fonte = await abrir(cfg, senha);
    } catch (e) {
      ultimo = (e as Error).message;
      if (codigoDoErro(ultimo) === 'SERVICO') continue; // tenta como SID
      break;
    }
    try {
      return {
        conectado: true, mensagem: 'Conexão feita.', connectString, versao: fonte.versaoServidor(),
        usuarioAdministrador: /^(SYS|SYSTEM)$/i.test(d.usuario), esquemas: await descobrirEsquemas(fonte),
      };
    } catch (e) {
      return { conectado: false, codigo: 'OUTRO', mensagem: `Conectou, mas não conseguiu consultar o banco. ${explicarErroOracle((e as Error).message)}` };
    } finally {
      await fonte.fechar().catch(() => undefined);
    }
  }
  const codigo = codigoDoErro(ultimo);
  return { conectado: false, codigo, mensagem: MENSAGENS[codigo!] ?? explicarErroOracle(ultimo) };
}

const ESQUEMA = /^[A-Z][A-Z0-9_$#]{0,127}$/;

/** Donos das tabelas ou das views do Winthor que este usuário enxerga, e as filiais de cada um. */
export async function descobrirEsquemas(fonte: Pick<FonteDados, 'consultar'>): Promise<EsquemaEncontrado[]> {
  const donos = await fonte.consultar<{ OWNER: string; VIEWS: number }>(
    `SELECT owner AS OWNER, MAX(v) AS VIEWS FROM (
       SELECT owner, 0 AS v FROM all_tables WHERE table_name = 'PCPEDC'
       UNION ALL SELECT owner, 1 FROM all_views WHERE view_name LIKE 'WMS\\_CLT\\_%' ESCAPE '\\')
      GROUP BY owner ORDER BY 2 DESC, 1`,
  );
  const achados: EsquemaEncontrado[] = [];
  for (const d of donos.filter((x) => ESQUEMA.test(String(x.OWNER))).slice(0, 20)) {
    let filiais: EsquemaEncontrado['filiais'] = [];
    try {
      filiais = (await fonte.consultar<{ CODIGO: unknown; NOME: unknown }>(`SELECT codigo AS CODIGO, NVL(fantasia, razaosocial) AS NOME FROM ${d.OWNER}.PCFILIAL ORDER BY codigo`, {}, 500))
        .map((f) => ({ codigo: String(f.CODIGO ?? '').trim(), nome: String(f.NOME ?? '').trim() })).filter((f) => /^\d+$/.test(f.codigo));
    } catch {
      // O usuário do conector normalmente não lê o cadastro de filiais: a tela pede para digitar.
    }
    achados.push({ nome: String(d.OWNER), filiais, temViews: Number(d.VIEWS) === 1 });
  }
  return achados;
}

// ------------------------------------------------------------------ conferência das views

export type ResultadoViews = ConferenciaViews & {
  podeMarcar: boolean;
  mensagemMarcacao: string;
};

/** Depois das credenciais: cada view e cada campo que o conector precisa, e a permissão de marcar o pedido. */
export async function testarViews(cfg: ReturnType<typeof validarConfig>['oracle'], senha: string, abrir: AbrirOracle = abrirDeVerdade): Promise<ResultadoViews> {
  const fonte = await abrir(cfg, senha);
  try {
    const c = await conferirViews(fonte, cfg.schema);
    try {
      await fonte.testarPermissaoMarcacao();
      return { ...c, podeMarcar: true, mensagemMarcacao: 'O conector pode marcar o pedido como importado.' };
    } catch (e) {
      return { ...c, podeMarcar: false, mensagemMarcacao: `O conector ainda não pode marcar o pedido como importado no Winthor (tabela PCPEDC, campos LOCALIZACAOPEDIDO e DTWMS). ${explicarErroOracle((e as Error).message)}` };
    }
  } finally {
    await fonte.fechar().catch(() => undefined);
  }
}

// ------------------------------------------------------------------ teste do WMS

export interface ResultadoWms {
  conectado: boolean;
  codigo?: 'SEM_ACESSO' | 'CHAVE' | 'OUTRO';
  mensagem: string;
}

export async function testarWms(d: DadosWms, chave: string): Promise<ResultadoWms> {
  const t = new HttpTransporte(d.urlBase, chave, 15_000, d.proxy || null);
  try {
    let r;
    try {
      r = await t.enviar({ metodo: 'GET', caminho: CAMINHO_SAUDE, semChave: true, timeoutMs: 15_000 });
    } catch (e) {
      return { conectado: false, codigo: 'SEM_ACESSO', mensagem: `O WMS não respondeu neste endereço. Confira a internet, o firewall (porta 443) e o proxy. (${(e as Error).message})` };
    }
    if (r.status !== 200) return { conectado: false, codigo: 'OUTRO', mensagem: `O endereço respondeu, mas não parece ser a API do WMS (HTTP ${r.status}).` };
    r = await t.enviar({ metodo: 'GET', caminho: CAMINHO_TESTE_CHAVE, timeoutMs: 15_000 });
    if (r.status === 200) return { conectado: true, mensagem: 'O WMS aceitou a chave.' };
    if (r.status === 401 || r.status === 403) return { conectado: false, codigo: 'CHAVE', mensagem: 'O WMS recusou a chave. Confira se ela foi copiada inteira, se está ativa e se é deste ambiente.' };
    return { conectado: false, codigo: 'OUTRO', mensagem: `O WMS respondeu de forma inesperada ao teste da chave (HTTP ${r.status}).` };
  } catch (e) {
    return { conectado: false, codigo: 'SEM_ACESSO', mensagem: `O WMS parou de responder durante o teste. (${(e as Error).message})` };
  } finally {
    await t.fechar().catch(() => undefined);
  }
}

// ------------------------------------------------------------------ montar a configuração

/** Aplica o que veio da tela por cima do arquivo atual, sem mexer no que a tela não mostra. */
export function juntarConfiguracao(atual: Json, v: unknown): Json {
  const e = (v ?? {}) as Json;
  const o = lerDadosOracle(e.oracle);
  const w = lerDadosWms(e.wms);
  const possiveis = enderecosOracle(o);
  const connectString = possiveis.includes(txt(e.oracle?.connectString)) ? txt(e.oracle.connectString) : possiveis[0]!;
  const m = (e.movimentos ?? {}) as Json;
  const k = (e.conciliacao ?? {}) as Json;
  const x = (e.expediente ?? {}) as Json;
  const nova: Json = {
    ...atual,
    ambiente: w.ambiente,
    modo: e.modo === 'normal' ? 'normal' : 'simulacao',
    fuso: txt(e.fuso) || 'America/Sao_Paulo',
    api: { ...atual.api, urlBase: w.urlBase, proxy: w.proxy && w.proxy === proxySemSenha(atual.api?.proxy) ? atual.api.proxy : w.proxy || null },
    oracle: { ...atual.oracle, connectString, usuario: o.usuario, schema: txt(e.oracle?.schema).toUpperCase(), filial: txt(String(e.oracle?.filial ?? '')), modoThick: o.modoThick, libDir: o.modoThick ? o.libDir : null },
    movimentos: {
      ...atual.movimentos, ativo: m.ativo === true, dataCorte: txt(m.dataCorte) || null,
      intervaloPedidosSeg: Number(m.intervaloPedidosSeg ?? 60), intervaloSituacaoSeg: Number(m.intervaloSituacaoSeg ?? 120), intervaloNfSeg: Number(m.intervaloNfSeg ?? 120),
      intervaloNotaSaidaSeg: Number(m.intervaloNotaSaidaSeg ?? 120),
    },
    cadastros: { ...atual.cadastros, intervaloMin: Number(e.cadastros?.intervaloMin ?? 15) },
    expediente: { ...atual.expediente, ativo: x.ativo === true, inicio: txt(x.inicio) || '06:00', fim: txt(x.fim) || '20:00', intervaloForaMin: Number(x.intervaloForaMin ?? 15) },
    conciliacao: { ...atual.conciliacao, ativa: k.ativa !== false, horario: txt(k.horario) || '03:00', dias: Number(k.dias ?? 3), estoque: k.estoque === true },
  };
  if (!nova.oracle.schema) throw new ErroPreenchimento('Escolha o esquema do Winthor.');
  if (!nova.oracle.filial) throw new ErroPreenchimento('Escolha a filial.');

  // A fila guarda o que ESTE destino já recebeu. Trocou o WMS, o esquema ou a filial: começa
  // outra, senão o destino novo nunca receberia o que o antigo já tem. A anterior fica no disco.
  const mudouDestino = atual.api?.urlBase && (String(atual.api.urlBase).replace(/\/+$/, '') !== w.urlBase
    || String(atual.oracle?.schema ?? '').toUpperCase() !== nova.oracle.schema || String(atual.oracle?.filial ?? '') !== nova.oracle.filial);
  if (mudouDestino) {
    const marca = new Date().toISOString().slice(0, 16).replace(/\D/g, '');
    nova.fila = { ...atual.fila, arquivo: `dados/fila-${w.ambiente}-filial${nova.oracle.filial}-${marca}.db` };
  }
  return nova;
}

// ------------------------------------------------------------------ processo separado

export type Pedido =
  | { acao: 'oracle'; dados: DadosOracle; senha: string }
  | { acao: 'views'; oracle: ReturnType<typeof validarConfig>['oracle']; senha: string }
  | { acao: 'wms'; dados: DadosWms; chave: string };


export type ExecutarPedido = <T>(p: Pedido) => Promise<T>;

export async function atenderPedido(p: Pedido): Promise<ResultadoOracle | ResultadoViews | ResultadoWms> {
  if (p.acao === 'oracle') return testarOracle(p.dados, p.senha);
  if (p.acao === 'views') return testarViews(p.oracle, p.senha);
  return testarWms(p.dados, p.chave);
}

const MARCA = '@@resultado@@';

/** Comando interno "assistente-teste": lê o pedido da entrada padrão e escreve o resultado. */
export async function comandoTeste(): Promise<number> {
  let entrada = '';
  for await (const parte of process.stdin.setEncoding('utf8')) entrada += parte;
  const r = await atenderPedido(JSON.parse(entrada) as Pedido);
  await new Promise<void>((ok) => process.stdout.write(`${MARCA}${JSON.stringify(r)}\n`, () => ok()));
  return 0;
}

export function executarEmProcesso(limiteMs = 150_000): ExecutarPedido {
  return <T>(p: Pedido) => new Promise<T>((resolver, rejeitar) => {
    // Empacotado, o programa já é o conector; a variável vazia impede o empacotador de abri-lo como Node.
    const filho = EMPACOTADO
      ? spawn(process.execPath, ['assistente-teste'], { windowsHide: true, stdio: 'pipe', env: { ...process.env, PKG_EXECPATH: '' } })
      : spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'assistente-teste'], { windowsHide: true, stdio: 'pipe' });
    let saida = '';
    let erro = '';
    const limite = setTimeout(() => filho.kill('SIGKILL'), limiteMs);
    filho.stdout.setEncoding('utf8').on('data', (d: string) => (saida += d));
    filho.stderr.setEncoding('utf8').on('data', (d: string) => (erro = (erro + d).slice(-2000)));
    filho.once('error', (e) => { clearTimeout(limite); rejeitar(e); });
    filho.once('close', () => {
      clearTimeout(limite);
      const i = saida.lastIndexOf(MARCA);
      if (i < 0) return rejeitar(new Error(erro.trim().split('\n')[0] || 'o teste demorou demais ou foi interrompido'));
      resolver(JSON.parse(saida.slice(i + MARCA.length)) as T);
    });
    filho.stdin.on('error', () => undefined);
    filho.stdin.end(JSON.stringify(p));
  });
}
