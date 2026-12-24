/**
 * Log estruturado: uma linha JSON por evento, um arquivo por dia (logs/conector-AAAA-MM-DD.log).
 *
 * LGPD: o log nunca guarda payload completo. Campos de documento (CPF/CNPJ) e segredos são
 * mascarados antes de gravar, inclusive dentro de mensagens de erro.
 */
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export type NivelLog = 'debug' | 'info' | 'warn' | 'error';
const PESO: Record<NivelLog, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const CHAVE_SEGREDO = /senha|password|passwd|api[-_]?key|segredo|secret|token|authorization/i;
const CHAVE_DOCUMENTO = /^(cnpj|cpf|cnpj_cpf|cgc|cgcent|documento)$/i;
const CHAVE_TEXTO_LIVRE = /^(mensagem|message|erro|error|detalhe|detalhes|motivo|texto)$/i;

/** 123.456.789-01 -> ***.456.789-**   |   12.345.678/0001-90 -> **.345.678/****-** */
export function mascararDocumento(valor: string): string {
  const digitos = valor.replace(/\D/g, '');
  if (digitos.length === 11) return `***.${digitos.slice(3, 6)}.${digitos.slice(6, 9)}-**`;
  if (digitos.length === 14) return `**.${digitos.slice(2, 5)}.${digitos.slice(5, 8)}/****-**`;
  if (digitos.length === 0) return valor;
  return '*'.repeat(Math.min(digitos.length, 8));
}

/** Mascara CPF/CNPJ (formatados ou só dígitos) dentro de texto livre. */
export function mascararTexto(texto: string): string {
  return texto
    .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, mascararDocumento)
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, mascararDocumento)
    .replace(/(?<![\d-])\d{14}(?!\d)/g, mascararDocumento)
    .replace(/(?<![\d-])\d{11}(?!\d)/g, mascararDocumento);
}

export function mascarar(valor: unknown, chave = '', profundidade = 0): unknown {
  if (profundidade > 8) return '[profundo]';
  if (CHAVE_SEGREDO.test(chave)) return valor === undefined || valor === null || valor === '' ? valor : '***';
  if (typeof valor === 'string') {
    if (CHAVE_DOCUMENTO.test(chave)) return mascararDocumento(valor);
    if (CHAVE_TEXTO_LIVRE.test(chave)) return mascararTexto(valor);
    return valor;
  }
  if (valor instanceof Error) {
    return { nome: valor.name, mensagem: mascararTexto(valor.message), pilha: valor.stack?.split('\n').slice(0, 6).join('\n') };
  }
  if (Array.isArray(valor)) return valor.slice(0, 50).map((v) => mascarar(v, chave, profundidade + 1));
  if (valor && typeof valor === 'object') {
    const saida: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(valor)) saida[k] = mascarar(v, k, profundidade + 1);
    return saida;
  }
  return valor;
}

export interface Logger {
  debug(evento: string, dados?: Record<string, unknown>): void;
  info(evento: string, dados?: Record<string, unknown>): void;
  warn(evento: string, dados?: Record<string, unknown>): void;
  error(evento: string, dados?: Record<string, unknown>): void;
}

export interface OpcoesLogger {
  pasta: string | null;
  nivel: NivelLog;
  retencaoDias?: number;
  console?: boolean;
  relogio?: () => Date;
}

function diaLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function criarLogger(op: OpcoesLogger): Logger & { limparAntigos(): number } {
  const relogio = op.relogio ?? (() => new Date());
  if (op.pasta) mkdirSync(op.pasta, { recursive: true });

  const escrever = (nivel: NivelLog, evento: string, dados?: Record<string, unknown>) => {
    if (PESO[nivel] < PESO[op.nivel]) return;
    const agora = relogio();
    const linha = JSON.stringify({ ts: agora.toISOString(), nivel, evento, ...(dados ? (mascarar(dados) as object) : {}) });
    if (op.pasta) {
      try {
        appendFileSync(join(op.pasta, `conector-${diaLocal(agora)}.log`), linha + '\n', 'utf8');
      } catch (e) {
        // Disco cheio ou pasta sem permissão: não derruba o conector por causa do log.
        process.stderr.write(`[log] falha ao gravar: ${(e as Error).message}\n`);
      }
    }
    if (op.console) (nivel === 'error' || nivel === 'warn' ? process.stderr : process.stdout).write(linha + '\n');
  };

  return {
    debug: (e, d) => escrever('debug', e, d),
    info: (e, d) => escrever('info', e, d),
    warn: (e, d) => escrever('warn', e, d),
    error: (e, d) => escrever('error', e, d),
    /** Apaga arquivos de log com mais de `retencaoDias` dias. Devolve quantos apagou. */
    limparAntigos(): number {
      if (!op.pasta || !op.retencaoDias) return 0;
      const limite = relogio().getTime() - op.retencaoDias * 86_400_000;
      let apagados = 0;
      for (const nome of readdirSync(op.pasta)) {
        if (!/^conector-\d{4}-\d{2}-\d{2}\.log$/.test(nome)) continue;
        const caminho = join(op.pasta, nome);
        if (statSync(caminho).mtimeMs < limite) {
          unlinkSync(caminho);
          apagados++;
        }
      }
      return apagados;
    },
  };
}

/** Logger que não grava nada (testes). */
export const loggerSilencioso: Logger = { debug() {}, info() {}, warn() {}, error() {} };
