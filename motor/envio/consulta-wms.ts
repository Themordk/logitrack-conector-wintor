/**
 * Consultas ao WMS para a conciliação. Só leitura, num ritmo que não disputa espaço com o
 * envio (o WMS conta as requisições por minuto).
 */
import { randomUUID } from 'node:crypto';
import { ENTIDADES } from '../contrato.js';
import { ErroTransporte, type Transporte } from './transporte.js';
import { MAX_LINHAS_CONSULTA_WMS } from './conferencia.js';

export type EntidadeDocumento = 'documento_saida' | 'documento_entrada';

export interface DocumentoNoWms {
  ativo: boolean;
  /** 9 cancelado, 8 cancelando, 99 excluído; os demais seguem o andamento no WMS. */
  status: number;
  /** `produto` vazio = o WMS só devolveu o id dele (nota de entrada). */
  itens: { produto: string | null; produtoId: string; quantidade: number; linha: string | null }[];
  /** O WMS cortou a lista de itens: só vale o que veio. */
  parcial: boolean;
}

export interface OpcoesConsultaWms {
  transporte: Transporte;
  timeoutMs?: number;
  /** Requisições por segundo. */
  porSegundo?: number;
  /** Base da espera depois de uma falha temporária. */
  esperaMs?: number;
  parando?: () => boolean;
}

export class ConsultaInterrompida extends Error {
  constructor() { super('Conciliação interrompida: o conector está parando.'); }
}

const TENTATIVAS = 5;
const INATIVO = new Set([8, 9, 99]);
const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ConsultaWms {
  private proxima = 0;

  constructor(private readonly op: OpcoesConsultaWms) {}

  private async esperar(ms: number): Promise<void> {
    // Em fatias: parar o serviço não espera a pausa inteira.
    for (let falta = ms; falta > 0; falta -= 500) {
      if (this.op.parando?.()) throw new ConsultaInterrompida();
      await dormir(Math.min(falta, 500));
    }
  }

  private async get(caminho: string): Promise<{ status: number; corpo: any }> {
    let ultimo = '';
    for (let t = 1; t <= TENTATIVAS; t++) {
      if (this.op.parando?.()) throw new ConsultaInterrompida();
      const agora = Date.now();
      const vez = Math.max(agora, this.proxima);
      this.proxima = vez + 1000 / (this.op.porSegundo ?? 4);
      if (vez > agora) await this.esperar(vez - agora);
      let espera = (this.op.esperaMs ?? 2_000) * 2 ** (t - 1);
      try {
        const r = await this.op.transporte.enviar({ metodo: 'GET', caminho, cabecalhos: { 'x-request-id': randomUUID() }, timeoutMs: this.op.timeoutMs });
        if (r.status !== 429 && r.status !== 408 && r.status < 500) return r;
        ultimo = `HTTP ${r.status}`;
        const pedido = Number(r.cabecalhos['retry-after']);
        if (pedido > 0) espera = Math.min(pedido, 120) * 1000;
      } catch (e) {
        if (!(e instanceof ErroTransporte)) throw e;
        ultimo = e.tipo === 'tempo_esgotado' ? 'demorou demais' : 'sem conexão';
      }
      if (t < TENTATIVAS) await this.esperar(espera);
    }
    throw new Error(`O WMS não respondeu à conciliação (${ultimo}). Ela será tentada de novo sozinha.`);
  }

  private dados(r: { status: number; corpo: any }): any {
    if (r.status === 401) throw new Error('A chave de API foi recusada pelo WMS (HTTP 401).');
    if (r.status !== 200 || r.corpo?.success !== true) {
      const m = r.corpo?.error?.message;
      throw new Error(`O WMS recusou a consulta da conciliação (HTTP ${r.status})${typeof m === 'string' ? `: ${m.slice(0, 200)}` : '.'}`);
    }
    return r.corpo.data;
  }

  async documento(entidade: EntidadeDocumento, codigo: string): Promise<DocumentoNoWms | null> {
    const r = await this.get(`${ENTIDADES[entidade].caminho}/${encodeURIComponent(codigo)}`);
    // Rota inexistente também é 404: não pode virar "documento não está no WMS".
    if (r.status === 404 && r.corpo?.error?.code !== 'ROUTE_NOT_FOUND' && r.corpo?.success === false) return null;
    const d = this.dados(r);
    if (!d || String(d.codigo_erp ?? '') !== codigo) throw new Error(`O WMS devolveu outro documento ao consultar ${codigo}.`);
    const linhas = (d[entidade === 'documento_saida' ? 'documento_saida_item' : 'documento_entrada_item'] ?? []) as Record<string, unknown>[];
    const status = Number(d.status);
    return {
      ativo: !INATIVO.has(status), status, parcial: linhas.length === MAX_LINHAS_CONSULTA_WMS, // mais que isso: o WMS já lê por páginas e mandou tudo
      itens: linhas.map((l) => ({ produto: l.codigo_erp_produto ? String(l.codigo_erp_produto) : null, produtoId: String(l.produto_id ?? ''), quantidade: Number(l.quantidade), linha: l.codigo_erp ? String(l.codigo_erp) : null })),
    };
  }

  private async paginas(base: string, linhas: (data: any) => any[], aoRegistro: (r: Record<string, any>) => void): Promise<void> {
    let cursor: string | null = null;
    do {
      const r = await this.get(`${base}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      const data = this.dados(r);
      const pag = r.corpo?.metadata?.paginacao;
      // Sem paginação não dá para saber se veio tudo; concluir com metade criaria diferença falsa.
      if (!pag || !Array.isArray(linhas(data))) throw new Error('O WMS respondeu a consulta da conciliação num formato desconhecido.');
      for (const l of linhas(data)) aoRegistro(l);
      const proximo: string | null = pag.has_more ? String(pag.next_cursor ?? '') : null;
      if (pag.has_more && (!proximo || proximo === cursor)) throw new Error('O WMS não informou como continuar a lista na conciliação.');
      cursor = proximo;
    } while (cursor);
  }

  /** Códigos dos documentos mexidos no WMS desde a data, e se estão valendo. */
  async documentosDesde(entidade: EntidadeDocumento, desde: Date): Promise<Map<string, boolean>> {
    const mapa = new Map<string, boolean>();
    await this.paginas(`${ENTIDADES[entidade].caminho}?limit=500&updated_since=${encodeURIComponent(desde.toISOString())}`, (d) => d, (l) => {
      const codigo = String(l.codigo_erp ?? '');
      if (codigo) mapa.set(codigo, (mapa.get(codigo) ?? false) || !INATIVO.has(Number(l.status)));
    });
    return mapa;
  }

  /** Documentos valendo no WMS mexidos desde a data, com o código do selo dos itens (null: gravado sem selo). */
  async documentosAtivos(entidade: EntidadeDocumento, desde: Date): Promise<{ codigo: string; id: string; selo: string | null }[]> {
    const mapa = new Map<string, { codigo: string; id: string; selo: string | null }>();
    await this.paginas(`${ENTIDADES[entidade].caminho}?limit=500&updated_since=${encodeURIComponent(desde.toISOString())}`, (d) => d, (l) => {
      const codigo = String(l.codigo_erp ?? '');
      if (codigo && !INATIVO.has(Number(l.status))) mapa.set(codigo, { codigo, id: String(l.id ?? ''), selo: typeof l.selo?.codigo === 'string' ? l.selo.codigo : null });
    });
    return [...mapa.values()];
  }

  /** Saldo físico por produto (só produtos com saldo). */
  async estoque(): Promise<Map<string, { quantidade: number; descricao: string }>> {
    const mapa = new Map<string, { quantidade: number; descricao: string }>();
    await this.paginas('/inventory/estoque?limit=500&somente_com_saldo=true', (d) => d?.itens, (l) => mapa.set(String(l.codigo_erp), this.saldo(l)));
    return mapa;
  }

  private saldo(l: Record<string, any>): { quantidade: number; descricao: string } {
    const q = l.totais?.fisico;
    if (q === null || q === undefined || !Number.isFinite(Number(q))) throw new Error('O WMS não informou o saldo físico na consulta de estoque.');
    return { quantidade: Number(q), descricao: String(l.descricao ?? '') };
  }

  /** Saldo físico de até 100 produtos, agora. Sem saldo ou sem cadastro no WMS = 0. */
  async estoqueDe(codigos: string[]): Promise<Map<string, { quantidade: number; descricao: string }>> {
    const d = this.dados(await this.get(`/inventory/estoque?codigos_erp=${encodeURIComponent(codigos.join(','))}`));
    const mapa = new Map<string, { quantidade: number; descricao: string }>();
    for (const c of [...(d?.sem_saldo ?? []), ...(d?.nao_encontrados ?? [])]) mapa.set(String(c), { quantidade: 0, descricao: '' });
    for (const l of d?.itens ?? []) mapa.set(String(l.codigo_erp), this.saldo(l));
    // Produto que não voltou não é saldo zero: é resposta incompleta.
    if (codigos.some((c) => !mapa.has(c))) throw new Error('O WMS não devolveu todos os produtos na segunda leitura do estoque.');
    return mapa;
  }
}
