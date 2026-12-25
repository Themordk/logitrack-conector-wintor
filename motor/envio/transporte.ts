/**
 * Transporte: como as requisições chegam ao LogiTrack.
 * - HttpTransporte: HTTPS real, conexão reaproveitada (keep-alive), proxy opcional.
 * - SimulacaoTransporte: grava cada requisição em arquivo e responde como se o
 *   LogiTrack tivesse aceitado. Usado para o cliente conferir os payloads antes do go-live.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Agent, ProxyAgent, request, type Dispatcher } from 'undici';
import { VERSAO_CONECTOR } from '../versao.js';

export { VERSAO_CONECTOR };

export interface RequisicaoHttp {
  metodo: 'GET' | 'POST' | 'PATCH';
  caminho: string;
  corpo?: unknown;
  cabecalhos?: Record<string, string>;
  timeoutMs?: number;
  /** true = não envia a API Key (só o /health). */
  semChave?: boolean;
}

export interface RespostaHttp {
  status: number;
  cabecalhos: Record<string, string>;
  /** Corpo já interpretado como JSON; null se não for JSON. */
  corpo: any;
  texto: string;
  duracaoMs: number;
}

export class ErroTransporte extends Error {
  constructor(public readonly tipo: 'tempo_esgotado' | 'rede', mensagem: string) {
    super(mensagem);
    this.name = 'ErroTransporte';
  }
}

export interface Transporte {
  enviar(req: RequisicaoHttp): Promise<RespostaHttp>;
  fechar(): Promise<void>;
}

const USER_AGENT = `conector-logitrack-winthor/${VERSAO_CONECTOR}`;

export class HttpTransporte implements Transporte {
  private readonly dispatcher: Dispatcher;
  /** Número desta instalação no WMS, depois de registrada. */
  instalacao: string | null = null;

  constructor(
    private readonly urlBase: string,
    private readonly apiKey: string,
    private readonly timeoutPadraoMs: number,
    proxy: string | null,
  ) {
    this.dispatcher = proxy
      ? new ProxyAgent({ uri: proxy, keepAliveTimeout: 30_000, connections: 4 })
      : new Agent({ keepAliveTimeout: 30_000, connections: 4 });
  }

  async enviar(req: RequisicaoHttp): Promise<RespostaHttp> {
    const timeoutMs = req.timeoutMs ?? this.timeoutPadraoMs;
    const cabecalhos: Record<string, string> = {
      accept: 'application/json',
      'user-agent': USER_AGENT,
      ...(req.corpo !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(req.semChave ? {} : { 'x-api-key': this.apiKey, ...(this.instalacao && req.metodo !== 'GET' ? { 'x-instalacao-id': this.instalacao } : {}) }),
      ...(req.cabecalhos ?? {}),
    };
    const inicio = Date.now();
    try {
      const r = await request(this.urlBase + req.caminho, {
        method: req.metodo,
        headers: cabecalhos,
        body: req.corpo !== undefined ? JSON.stringify(req.corpo) : undefined,
        dispatcher: this.dispatcher,
        signal: AbortSignal.timeout(timeoutMs),
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
      });
      const texto = await r.body.text();
      let corpo: unknown = null;
      try {
        corpo = texto ? JSON.parse(texto) : null;
      } catch {
        corpo = null;
      }
      const cab: Record<string, string> = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined) cab[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
      return { status: r.statusCode, cabecalhos: cab, corpo, texto, duracaoMs: Date.now() - inicio };
    } catch (e) {
      const err = e as { name?: string; code?: string; message?: string };
      const tempo =
        err.name === 'TimeoutError' || err.name === 'AbortError' ||
        err.code === 'UND_ERR_HEADERS_TIMEOUT' || err.code === 'UND_ERR_BODY_TIMEOUT' || err.code === 'UND_ERR_CONNECT_TIMEOUT';
      throw new ErroTransporte(tempo ? 'tempo_esgotado' : 'rede', `${err.code ?? err.name ?? 'erro'}: ${err.message ?? ''}`.trim());
    }
  }

  async fechar(): Promise<void> {
    await this.dispatcher.close();
  }
}

export class SimulacaoTransporte implements Transporte {
  private seq = 0;

  constructor(private readonly pasta: string) {
    mkdirSync(pasta, { recursive: true });
  }

  async enviar(req: RequisicaoHttp): Promise<RespostaHttp> {
    const inicio = Date.now();
    if (req.metodo === 'GET') {
      return this.resposta(200, { success: true, data: { status: 'ok', simulacao: true } }, inicio);
    }
    if (/\/notas-fiscais/.test(req.caminho)) {
      this.gravar(req);
      return this.resposta(200, { success: true, data: { status: 'created', id: `simulado-${randomUUID()}` } }, inicio);
    }
    this.gravar(req);

    if (/\/cancel$/.test(req.caminho.split('?')[0] ?? '')) {
      return this.resposta(200, { success: true, data: { status: 'cancelled', simulacao: true } }, inicio);
    }
    const itens = (req.corpo as { items?: { codigo_erp?: string; id_alteracao?: string }[] })?.items ?? [];
    return this.resposta(
      207,
      {
        success: true,
        data: {
          total: itens.length,
          created: itens.length,
          updated: 0,
          errors: 0,
          results: itens.map((i) => ({
            codigo_erp: i.codigo_erp ?? '?',
            ...(i.id_alteracao !== undefined ? { id_alteracao: i.id_alteracao } : {}),
            status: 'created',
            id: `simulado-${randomUUID()}`,
          })),
        },
        metadata: { request_id: randomUUID(), processing_ms: 1 },
      },
      inicio,
    );
  }

  private gravar(req: RequisicaoHttp): void {
    this.seq++;
    const nomeBase = req.caminho.replace(/^\//, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const arquivo = join(this.pasta, `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(this.seq).padStart(6, '0')}-${nomeBase}.json`);
    const cab = { ...(req.cabecalhos ?? {}) };
    writeFileSync(arquivo, JSON.stringify({ metodo: req.metodo, caminho: req.caminho, cabecalhos: cab, corpo: req.corpo }, null, 2), 'utf8');
  }

  private resposta(status: number, corpo: unknown, inicio: number): RespostaHttp {
    return { status, cabecalhos: {}, corpo, texto: JSON.stringify(corpo), duracaoMs: Date.now() - inicio };
  }

  async fechar(): Promise<void> {}
}
