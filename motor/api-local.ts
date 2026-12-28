/**
 * Interface local (127.0.0.1) que o aplicativo usa para mostrar a situação e comandar o serviço.
 *
 * Mesmo desenho do agente de impressão:
 *   - escuta só em 127.0.0.1;
 *   - exige o cabeçalho X-LT-Token com o código gravado na pasta de dados;
 *   - recusa pedidos com Origin (páginas da internet abertas no navegador) e com Host
 *     diferente de 127.0.0.1/localhost;
 *   - corpo JSON de no máximo 16 KB.
 *
 * Dois códigos: o comum consulta, pede uma leitura e tenta de novo; o de administrador também pausa,
 * reprocessa e reinicia. O arquivo do segundo só abre para administradores do Windows.
 *
 * Respostas: { ok: true, ... } ou { ok: false, codigo, mensagem }.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Logger } from './log.js';

const LIMITE_CORPO = 16 * 1024;

export type Corpo = Record<string, unknown>;
export type Resposta = { ok: boolean; status?: number } & Corpo;

export interface Rota {
  admin?: boolean;
  executar(corpo: Corpo, consulta: URLSearchParams): Resposta | Promise<Resposta>;
}

/** Lê o código da interface local, criando na primeira vez. */
export function obterToken(arquivo: string): { token: string; novo: boolean } {
  if (existsSync(arquivo)) {
    const t = readFileSync(arquivo, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(t)) return { token: t, novo: false };
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(arquivo, token, { encoding: 'utf8', mode: 0o600 });
  return { token, novo: true };
}

function iguais(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const recusa = (status: number, codigo: string, mensagem: string): Resposta => ({ ok: false, status, codigo, mensagem });

function responder(res: ServerResponse, r: Resposta): void {
  const { status, ...corpo } = r;
  const texto = JSON.stringify(corpo);
  res.writeHead(r.ok ? 200 : (status ?? 400), {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(texto),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(texto);
}

async function lerCorpo(req: IncomingMessage): Promise<Corpo | Resposta> {
  const partes: Buffer[] = [];
  let tamanho = 0;
  for await (const p of req as AsyncIterable<Buffer>) {
    tamanho += p.length;
    if (tamanho > LIMITE_CORPO) return recusa(413, 'PEDIDO_GRANDE', 'Pedido muito grande.');
    partes.push(p);
  }
  if (!tamanho) return {};
  try {
    const v = JSON.parse(Buffer.concat(partes).toString('utf8')) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Corpo;
  } catch {
    // cai na recusa
  }
  return recusa(400, 'PEDIDO_INVALIDO', 'O pedido não é um JSON válido.');
}

export async function iniciarApiLocal(op: { porta: number; token: string; tokenAdmin: string; rotas: Record<string, Rota>; log: Logger }): Promise<{ servidor: Server; porta: number }> {
  let hosts = new Set<string>();

  const atender = async (req: IncomingMessage): Promise<Resposta> => {
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) return recusa(403, 'SOMENTE_LOCAL', 'Acesso permitido apenas neste computador.');
    if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return recusa(403, 'HOST_INVALIDO', 'Pedido recusado.');
    if (req.headers.origin) return recusa(403, 'ORIGEM_RECUSADA', 'Pedidos de páginas da internet não são aceitos.');
    const token = String(req.headers['x-lt-token'] ?? '');
    const admin = iguais(token, op.tokenAdmin);
    if (!admin && !iguais(token, op.token)) return recusa(401, 'TOKEN_INVALIDO', 'Código da interface local ausente ou inválido.');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rota = op.rotas[`${req.method} ${url.pathname}`];
    if (!rota) return recusa(404, 'ROTA_INEXISTENTE', 'Rota não encontrada.');
    if (rota.admin && !admin) return recusa(403, 'SO_ADMINISTRADOR', 'Esta ação pede um administrador do Windows.');
    const corpo = req.method === 'POST' ? await lerCorpo(req) : {};
    if (corpo.ok === false && 'codigo' in corpo) return corpo as Resposta;
    return rota.executar(corpo, url.searchParams);
  };

  const servidor = createServer((req, res) => {
    atender(req)
      .catch((e) => {
        op.log.error('api_local.erro', { erro: e });
        return recusa(500, 'ERRO_INTERNO', 'Erro interno do conector. Veja os logs.');
      })
      .then((r) => responder(res, r))
      .catch(() => res.destroy());
  });
  servidor.requestTimeout = 60_000;
  servidor.headersTimeout = 10_000;
  await new Promise<void>((resolver, rejeitar) => {
    servidor.once('error', rejeitar);
    servidor.listen(op.porta, '127.0.0.1', () => {
      servidor.off('error', rejeitar);
      resolver();
    });
  });
  const endereco = servidor.address();
  const porta = typeof endereco === 'object' && endereco ? endereco.port : op.porta;
  hosts = new Set([`127.0.0.1:${porta}`, `localhost:${porta}`]);
  return { servidor, porta };
}
