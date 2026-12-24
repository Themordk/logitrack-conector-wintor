/**
 * Registro do serviço do Windows (pelo NSSM) e permissões da pasta de dados.
 *
 *   C:\ProgramData\CORE LogiTrack\Conector Winthor
 *     config\ dados\ copias\   Sistema, Administradores e a conta do serviço
 *     logs\                    + Usuários: leitura
 *     api-token                + Usuários: leitura (o aplicativo precisa)
 *     api-token-admin          sem Usuários
 *
 * O serviço usa uma conta própria do Windows (NT SERVICE\...), sem senha e sem poderes de
 * administrador. As permissões usam SIDs, que não mudam com o idioma do Windows.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EMPACOTADO, pastaDados, pastaPrograma } from '../motor/caminhos.js';
import { CONTA_SERVICO, NOME_SERVICO, sidDoServico, TITULO_SERVICO } from '../motor/windows.js';

const SISTEMA = '*S-1-5-18';
const ADMINISTRADORES = '*S-1-5-32-544';
const USUARIOS = '*S-1-5-32-545';
const SERVICO = `*${sidDoServico(NOME_SERVICO)}`;
const WINDOWS = process.platform === 'win32';

function sistema(exe: string, args: string[]): string {
  const caminho = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', `${exe}.exe`);
  try {
    return execFileSync(existsSync(caminho) ? caminho : `${exe}.exe`, args, { windowsHide: true, timeout: 60_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as Error & { stdout?: string; stderr?: string };
    throw new Error(`${exe} ${args[0] ?? ''}: ${`${err.stdout ?? ''} ${err.stderr ?? ''}`.trim() || err.message}`);
  }
}

const icacls = (args: string[]) => sistema('icacls', args);

export function ehAdministrador(): boolean {
  if (!WINDOWS) return process.getuid?.() === 0;
  try {
    return /S-1-16-(12288|16384)/.test(sistema('whoami', ['/groups']));
  } catch {
    return false;
  }
}

/** Deixa Usuários lerem um arquivo. Quem criou o arquivo pode mudar a permissão dele. */
export function liberarLeitura(arquivo: string): void {
  if (!WINDOWS) return;
  try {
    icacls([arquivo, '/grant', `${USUARIOS}:R`]);
  } catch {
    // o aplicativo mostra que não conseguiu ler
  }
}

export function protegerPastaDados(base = pastaDados()): void {
  for (const p of ['config', 'dados', 'copias', 'logs']) mkdirSync(join(base, p), { recursive: true });
  if (!WINDOWS) return;
  // A conta do serviço só existe depois que ele é registrado.
  const servico = servicoInstalado() ? [`${SERVICO}:(OI)(CI)M`] : [];
  icacls([base, '/inheritance:r', '/grant:r', `${SISTEMA}:(OI)(CI)F`, `${ADMINISTRADORES}:(OI)(CI)F`, ...servico, `${USUARIOS}:(RX)`]);
  icacls([join(base, 'logs'), '/grant:r', `${USUARIOS}:(OI)(CI)RX`]);
}

function nssm(): string {
  const exe = join(pastaPrograma(), 'nssm.exe');
  if (!existsSync(exe)) throw new Error(`nssm.exe não encontrado em ${pastaPrograma()}. Instale o conector de novo.`);
  return exe;
}

function chamarNssm(...args: string[]): string {
  return execFileSync(nssm(), args, { windowsHide: true, timeout: 60_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function servicoInstalado(): boolean {
  if (!WINDOWS) return false;
  try {
    sistema('sc', ['query', NOME_SERVICO]);
    return true;
  } catch {
    return false;
  }
}

function estadoServico(): string {
  // Os nomes dos estados não são traduzidos pelo Windows.
  return /\b(STOPPED|START_PENDING|STOP_PENDING|RUNNING|PAUSED|PAUSE_PENDING|CONTINUE_PENDING)\b/.exec(sistema('sc', ['query', NOME_SERVICO]))?.[1] ?? 'DESCONHECIDO';
}

/**
 * Para o serviço e só volta quando ele estiver parado. Um pedido de parada feito logo depois
 * do início é recusado pelo Windows, por isso insiste até valer.
 */
export function pararServico(limiteMs = 90_000): void {
  if (!servicoInstalado()) return;
  const fim = Date.now() + limiteMs;
  for (;;) {
    if (estadoServico() === 'STOPPED') return;
    try {
      sistema('net', ['stop', NOME_SERVICO]);
    } catch {
      // ainda iniciando, ou já parando: confere o estado de novo
    }
    if (estadoServico() === 'STOPPED') return;
    if (Date.now() > fim) throw new Error(`O serviço não parou em ${Math.round(limiteMs / 1000)} segundos (estado ${estadoServico()}).`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
  }
}

/** Registra (ou atualiza) o serviço, libera a pasta de dados para a conta dele e, se pedido, inicia. */
export function instalarServico(op: { iniciar: boolean }): void {
  if (!WINDOWS) throw new Error('O serviço só pode ser registrado no Windows.');
  if (!EMPACOTADO) throw new Error('Use o programa instalado (conector.exe) para registrar o serviço.');
  pararServico();
  const logs = join(pastaDados(), 'logs');
  if (!servicoInstalado()) chamarNssm('install', NOME_SERVICO, process.execPath, 'servico');
  const ajustes: string[][] = [
    ['Application', process.execPath],
    ['AppParameters', 'servico'],
    ['AppDirectory', pastaPrograma()],
    ['DisplayName', TITULO_SERVICO],
    ['Description', 'Leva os dados do Winthor para o WMS CORE LogiTrack e confere o que foi gravado.'],
    ['Start', 'SERVICE_DELAYED_AUTO_START'],
    ['AppExit', 'Default', 'Restart'],
    ['AppRestartDelay', '10000'],
    // Parada: Ctrl+C e até 60 s para terminar o envio em andamento.
    ['AppStopMethodConsole', '60000'],
    ['AppStdout', join(logs, 'servico-saida.log')],
    ['AppStderr', join(logs, 'servico-saida.log')],
    ['AppRotateFiles', '1'],
    ['AppRotateBytes', '10485760'],
  ];
  for (const a of ajustes) chamarNssm('set', NOME_SERVICO, ...a);
  // Conta virtual não tem senha: nem a opção vazia pode ser informada. O NSSM também sabe trocar.
  try {
    sistema('sc', ['config', NOME_SERVICO, 'obj=', CONTA_SERVICO]);
  } catch {
    chamarNssm('set', NOME_SERVICO, 'ObjectName', CONTA_SERVICO);
  }
  protegerPastaDados();
  // Cai mais de uma vez: o Windows também tenta de novo.
  sistema('sc', ['failure', NOME_SERVICO, 'reset=', '86400', 'actions=', 'restart/60000/restart/60000/restart/300000']);
  if (op.iniciar) iniciarServico();
}

export function iniciarServico(): void {
  sistema('sc', ['start', NOME_SERVICO]);
}

export function removerServico(): void {
  if (!servicoInstalado()) return;
  pararServico();
  sistema('sc', ['delete', NOME_SERVICO]);
}
