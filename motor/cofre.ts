/**
 * Cofre de segredos: senha do Oracle e API Key do LogiTrack.
 *
 * O arquivo config/segredos.dat só abre NESTA máquina: copiá-lo para outro computador não
 * revela nada. Três métodos, escolhidos nesta ordem no Windows:
 *
 * 1. dpapi-maquina — DPAPI do Windows (escopo da máquina) via PowerShell. É o padrão.
 * 2. aes-256-gcm-maquina — quando o PowerShell não existe ou não funciona (edições "Lite"
 *    do Windows removem o PowerShell). AES-256-GCM com chave derivada (HKDF-SHA256) do
 *    MachineGuid do Windows, lido do registro com reg.exe, mais um sal aleatório.
 * 3. aes-256-gcm — chave aleatória em arquivo separado. Só quando nem o MachineGuid pode
 *    ser lido (último recurso no Windows; padrão em desenvolvimento/Linux).
 *
 * Em todos os casos o arquivo recebe permissão restrita a Administradores, SYSTEM (o
 * serviço) e o usuário que configurou. O segredo nunca passa por linha de comando nem
 * por variável de ambiente.
 */
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, win32 } from 'node:path';
import { NOME_SERVICO, sidDoServico } from './windows.js';

export interface Segredos {
  oracleSenha: string;
  apiKey: string;
}

export type MetodoCofre = 'dpapi-maquina' | 'aes-256-gcm-maquina' | 'aes-256-gcm';

interface ArquivoCofre {
  versao: 1;
  metodo: MetodoCofre;
  dados: string;
  iv?: string;
  tag?: string;
  sal?: string;
}

const CONTEXTO = 'CORE-LogiTrack-Conector-Winthor-v1';

// ---------------------------------------------------------------- recursos do Windows

type ExecutavelWindows = 'powershell' | 'icacls' | 'reg' | 'whoami';

/**
 * Caminho completo de um executável do Windows, sem depender do PATH (instaladores como o
 * do Oracle Client costumam reescrever o PATH e tirar as pastas do sistema).
 */
export function resolverExecutavelWindows(
  nome: ExecutavelWindows,
  env: NodeJS.ProcessEnv = process.env,
  existe: (caminho: string) => boolean = existsSync,
): { caminho: string; tentados: string[] } {
  const raizes = [...new Set([env.SystemRoot, env.SYSTEMROOT, env.windir, env.WINDIR, 'C:\\Windows'].filter((r): r is string => !!r))];
  const candidatos: string[] = [];
  for (const r of raizes) {
    if (nome === 'powershell') {
      candidatos.push(win32.join(r, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
      candidatos.push(win32.join(r, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    } else {
      candidatos.push(win32.join(r, 'System32', `${nome}.exe`));
    }
  }
  if (nome === 'powershell') {
    for (const pf of [env.ProgramFiles, env.ProgramW6432].filter((p): p is string => !!p)) {
      candidatos.push(win32.join(pf, 'PowerShell', '7', 'pwsh.exe'));
    }
  }
  const achado = candidatos.find((c) => existe(c));
  return { caminho: achado ?? `${nome}.exe`, tentados: [...new Set(candidatos)] };
}

/** O que o cofre precisa do sistema operacional (substituível nos testes). */
export interface RecursosSistema {
  dpapiProteger(base64: string): string;
  dpapiAbrir(base64: string): string;
  /** MachineGuid do Windows; null se não for possível ler. */
  idMaquina(): string | null;
  /** SID do usuário atual; null se não for possível ler. */
  sidUsuarioAtual(): string | null;
  /** Restringe o arquivo aos SIDs informados. Lança erro se não conseguir. */
  restringirAcesso(caminho: string, sids: string[]): void;
}

function executar(nome: ExecutavelWindows, args: string[], entrada = ''): string {
  const { caminho, tentados } = resolverExecutavelWindows(nome);
  try {
    return execFileSync(caminho, args, { input: entrada, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === 'ENOENT') throw new Error(`${nome}.exe não existe neste Windows (procurado em: ${tentados.join('; ')}).`);
    const detalhe = String(err.stderr ?? '').trim().split('\n')[0];
    throw new Error(`${nome}.exe falhou: ${detalhe || err.message}`);
  }
}

const PS_PROTEGER = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$entropia = [Text.Encoding]::UTF8.GetBytes('${CONTEXTO}')
$cifrado = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropia, [Security.Cryptography.DataProtectionScope]::LocalMachine)
[Convert]::ToBase64String($cifrado)
`;

const PS_ABRIR = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$b64 = [Console]::In.ReadToEnd().Trim()
$entropia = [Text.Encoding]::UTF8.GetBytes('${CONTEXTO}')
$bytes = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($b64), $entropia, [Security.Cryptography.DataProtectionScope]::LocalMachine)
[Convert]::ToBase64String($bytes)
`;

const ARGS_PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];

export const recursosWindows: RecursosSistema = {
  dpapiProteger: (b64) => executar('powershell', [...ARGS_PS, PS_PROTEGER], b64),
  dpapiAbrir: (b64) => executar('powershell', [...ARGS_PS, PS_ABRIR], b64),
  idMaquina() {
    try {
      const saida = executar('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64']);
      return /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{36})/.exec(saida)?.[1]?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  },
  sidUsuarioAtual() {
    try {
      return /S-1-[0-9-]+/.exec(executar('whoami', ['/user', '/fo', 'csv', '/nh']))?.[0] ?? null;
    } catch {
      return null;
    }
  },
  restringirAcesso(caminho, sids) {
    const restringir = (lista: string[]) => executar('icacls', [caminho, '/inheritance:r', '/grant:r', ...lista.map((s) => `*${s}:F`)]);
    try {
      restringir(sids);
    } catch (e) {
      // Sem o serviço registrado, a conta dele ainda não existe para o Windows.
      const semServico = sids.filter((s) => s !== sidDoServico(NOME_SERVICO));
      if (semServico.length === sids.length) throw e;
      restringir(semServico);
    }
  },
};

// ---------------------------------------------------------------- cifra

function cifrar(chave: Buffer, texto: string): { dados: string; iv: string; tag: string } {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', chave, iv);
  const dados = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return { dados: dados.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

function decifrar(chave: Buffer, a: ArquivoCofre): string {
  const d = createDecipheriv('aes-256-gcm', chave, Buffer.from(a.iv ?? '', 'base64'));
  d.setAuthTag(Buffer.from(a.tag ?? '', 'base64'));
  return Buffer.concat([d.update(Buffer.from(a.dados, 'base64')), d.final()]).toString('utf8');
}

function chaveDaMaquina(idMaquina: string, sal: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(idMaquina, 'utf8'), sal, CONTEXTO, 32));
}

function caminhoChaveArquivo(arquivoSegredos: string): string {
  return `${arquivoSegredos}.chave`;
}

function obterChaveArquivo(arquivoSegredos: string, criar: boolean): Buffer {
  const caminho = caminhoChaveArquivo(arquivoSegredos);
  if (existsSync(caminho)) {
    const chave = readFileSync(caminho);
    if (chave.length !== 32) throw new Error(`Arquivo de chave inválido: ${caminho}`);
    return chave;
  }
  if (!criar) throw new Error(`Arquivo de chave não encontrado: ${caminho}`);
  const chave = randomBytes(32);
  writeFileSync(caminho, chave, { mode: 0o600 });
  chmodSync(caminho, 0o600);
  return chave;
}

// ---------------------------------------------------------------- API

export interface OpcoesCofre {
  plataforma?: NodeJS.Platform;
  recursos?: RecursosSistema;
}

export interface ResultadoGravacao {
  metodo: MetodoCofre;
  avisos: string[];
}

export function gravarSegredos(arquivo: string, segredos: Segredos, op: OpcoesCofre = {}): ResultadoGravacao {
  validarSegredos(segredos);
  return gravarCofre(arquivo, JSON.stringify(segredos), op);
}

/** Grava qualquer texto cifrado para este computador. */
export function gravarCofre(arquivo: string, texto: string, op: OpcoesCofre = {}): ResultadoGravacao {
  const plataforma = op.plataforma ?? process.platform;
  const rec = op.recursos ?? recursosWindows;
  mkdirSync(dirname(arquivo), { recursive: true });
  const avisos: string[] = [];
  let conteudo: ArquivoCofre | null = null;
  const arquivosParaRestringir = [arquivo];

  if (plataforma === 'win32') {
    try {
      // Entrada em base64: evita problema de acentuação na página de código do console.
      conteudo = { versao: 1, metodo: 'dpapi-maquina', dados: rec.dpapiProteger(Buffer.from(texto, 'utf8').toString('base64')) };
    } catch (e) {
      const id = rec.idMaquina();
      if (id) {
        const sal = randomBytes(16);
        conteudo = { versao: 1, metodo: 'aes-256-gcm-maquina', sal: sal.toString('base64'), ...cifrar(chaveDaMaquina(id, sal), texto) };
        avisos.push(`PowerShell indisponível neste Windows (${(e as Error).message}). Segredos cifrados com AES-256 e chave derivada da identidade desta máquina: o arquivo só abre neste computador.`);
      } else {
        avisos.push(`PowerShell e identidade da máquina indisponíveis neste Windows (${(e as Error).message}). Segredos cifrados com AES-256 e chave em arquivo separado (${caminhoChaveArquivo(arquivo)}). Proteja a pasta config.`);
      }
    }
  }
  if (!conteudo) {
    conteudo = { versao: 1, metodo: 'aes-256-gcm', ...cifrar(obterChaveArquivo(arquivo, true), texto) };
    arquivosParaRestringir.push(caminhoChaveArquivo(arquivo));
  }

  writeFileSync(arquivo, JSON.stringify(conteudo, null, 2), { mode: 0o600 });

  if (plataforma === 'win32') {
    // Administradores, SYSTEM e a conta do serviço (que não é administradora)
    const sids = ['S-1-5-32-544', 'S-1-5-18', sidDoServico(NOME_SERVICO)];
    const sid = rec.sidUsuarioAtual();
    if (sid && !sids.includes(sid)) sids.push(sid);
    try {
      for (const a of arquivosParaRestringir) rec.restringirAcesso(a, sids);
      if (!sid) avisos.push('Não foi possível identificar o usuário atual; rode o conector como administrador ou como o serviço.');
    } catch (e) {
      avisos.push(`Não foi possível restringir as permissões do arquivo (${(e as Error).message}). A senha está cifrada; restrinja a pasta config manualmente se desejar.`);
    }
  }
  return { metodo: conteudo.metodo, avisos };
}

export function metodoDoCofre(arquivo: string): MetodoCofre | null {
  try {
    return (JSON.parse(readFileSync(arquivo, 'utf8')) as ArquivoCofre).metodo ?? null;
  } catch {
    return null;
  }
}

export function lerSegredos(arquivo: string, op: OpcoesCofre = {}): Segredos {
  const segredos = JSON.parse(abrirCofre(arquivo, op)) as Segredos;
  validarSegredos(segredos);
  return segredos;
}

/**
 * Chave que cifra a fila deste computador; criada na primeira vez.
 * `filaExiste` evita criar uma chave nova por cima de uma fila que precisa da antiga.
 */
export function chaveDaFila(arquivo: string, filaCifrada: boolean, op: OpcoesCofre = {}): Buffer {
  if (!existsSync(arquivo)) {
    if (filaCifrada) throw new Error(`A chave da fila não foi encontrada (${arquivo}). Sem ela, a fila deste computador não abre.`);
    gravarCofre(arquivo, randomBytes(32).toString('base64'), op);
  }
  const chave = Buffer.from(abrirCofre(arquivo, op), 'base64');
  if (chave.length !== 32) throw new Error(`Chave da fila inválida: ${arquivo}`);
  return chave;
}

export function abrirCofre(arquivo: string, op: OpcoesCofre = {}): string {
  if (!existsSync(arquivo)) {
    throw new Error(`Segredos não configurados (${arquivo}). Rode: conector configurar`);
  }
  const rec = op.recursos ?? recursosWindows;
  const plataforma = op.plataforma ?? process.platform;
  const conteudo = JSON.parse(readFileSync(arquivo, 'utf8')) as ArquivoCofre;
  let texto: string;
  try {
    if (conteudo.metodo === 'dpapi-maquina') {
      if (plataforma !== 'win32') throw new Error('cifrado com a DPAPI do Windows');
      texto = Buffer.from(rec.dpapiAbrir(conteudo.dados), 'base64').toString('utf8');
    } else if (conteudo.metodo === 'aes-256-gcm-maquina') {
      const id = rec.idMaquina();
      if (!id) throw new Error('não foi possível ler a identidade desta máquina (reg.exe)');
      texto = decifrar(chaveDaMaquina(id, Buffer.from(conteudo.sal ?? '', 'base64')), conteudo);
    } else if (conteudo.metodo === 'aes-256-gcm') {
      texto = decifrar(obterChaveArquivo(arquivo, false), conteudo);
    } else {
      throw new Error(`método desconhecido: ${String((conteudo as { metodo?: string }).metodo)}`);
    }
  } catch (e) {
    throw new Error(`Não foi possível abrir os segredos (${(e as Error).message}). Se o arquivo veio de outro computador ou foi alterado, rode: conector configurar`);
  }
  return texto;
}

function validarSegredos(s: Segredos): void {
  if (!s || typeof s.oracleSenha !== 'string' || s.oracleSenha === '') throw new Error('Senha do Oracle ausente.');
  // Pode estar vazia: em simulação nada é enviado. Quem envia de verdade confere (servico.ts).
  if (typeof s.apiKey !== 'string') throw new Error('API Key ausente.');
}
