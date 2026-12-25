/**
 * Gateway falso para testes: imita o integration-gateway v1.18 do LogiTrack.
 * - Limite de lote por entidade (parceiros 200, produtos 100, demais 50), "Max N itens".
 * - Resposta 207 com resultado por item; referências resolvidas por codigo_erp.
 * - Cancelamento com Idempotency-Key.
 * - Falhas injetáveis por roteiro (status, atraso, cabeçalhos).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { calcularSelo } from '../motor/envio/selo.js';

export interface Falha {
  status: number;
  corpo?: unknown;
  cabecalhos?: Record<string, string>;
  atrasoMs?: number;
}

export interface Chamada {
  metodo: string;
  caminho: string;
  corpo: any;
  cabecalhos: Record<string, string | string[] | undefined>;
}

const LIMITES: Record<string, number> = { parceiros: 200, produtos: 100 };

/** [campo, segmento da entidade citada, rótulo do erro] */
const OBRIGATORIAS: Record<string, [string, string, string][]> = {
  produtos: [['parceiro_codigo_erp', 'parceiros', 'Parceiro']],
  'documentos-entrada': [['parceiro_codigo_erp', 'parceiros', 'Parceiro'], ['tipo_entrada_codigo_erp', 'tipos-entrada', 'Tipo entrada']],
  'documentos-saida': [['parceiro_codigo_erp', 'parceiros', 'Parceiro'], ['tipo_saida_codigo_erp', 'tipos-saida', 'Tipo saida']],
};
const OPCIONAIS: Record<string, [string, string][]> = {
  parceiros: [['rota_codigo_erp', 'rotas']],
  produtos: [['grupo_codigo_erp', 'grupos']],
  'documentos-saida': [['rota_codigo_erp', 'rotas']],
};

/** Dígito verificador da chave da NF-e. */
export function digitoChave(c43: string): string {
  if (!/^\d{43}$/.test(c43)) return '?';
  const soma = [...c43].reverse().reduce((s, d, i) => s + Number(d) * (2 + (i % 8)), 0);
  const r = soma % 11;
  return String(r < 2 ? 0 : 11 - r);
}
export function chaveNfe(numero: number, serie = 1): string {
  const base = `23${'2612'}${'11222333000181'}55${String(serie).padStart(3, '0')}${String(numero).padStart(9, '0')}1${'12345678'}`;
  return base + digitoChave(base);
}

export interface DocumentoWms {
  id: string;
  codigo_erp: string;
  id_alteracao: string | null;
  numero_pedido?: number;
  numero_nota?: string;
  status: number;
  selo?: { codigo: string };
  /** codigo_erp = código da linha no ERP, quando enviado. */
  itens: { codigo_erp_produto: string; quantidade: number; codigo_erp?: string | null }[];
}

/** Como integracao_conector_* no banco do WMS (uma instalação ativa por empresa). */
export interface ConectorFalso {
  ativa: { numero: string; computador: string } | null;
  desativadas: Set<string>;
  trocaLiberada: boolean;
  acoes: { id: string; tipo: string; rotina?: string; documento?: string; expira_em?: string }[];
  sinais: any[];
  resultados: { id: string; resultado: string; detalhe: string }[];
  versao: string | null;
}
export const conectorFalso = (): ConectorFalso => ({ ativa: null, desativadas: new Set(), trocaLiberada: false, acoes: [], sinais: [], resultados: [], versao: null });

export class GatewayFalso {
  private servidor!: Server;
  url = '';
  apiKey = 'chave-valida';
  chamadas: Chamada[] = [];
  emVoo = 0;
  maxEmVoo = 0;
  /** Respostas forçadas para as próximas requisições de POST (fila FIFO). */
  roteiro: Falha[] = [];
  /** Atraso aplicado a todo POST. */
  atrasoMs = 0;
  /** codigo_erp -> mensagem de erro do item. */
  errosPorCodigo = new Map<string, string>();
  /** Limite de lote forçado (simula servidor mais restrito). */
  limiteForcado: number | null = null;
  saudeOk = true;
  /** Opção da conexão no WMS. */
  permiteReenvioCancelado = true;
  /** true = o WMS aceita o cancelamento e só conclui depois (conferência em andamento). */
  cancelamentoDemorado = false;
  /** entidade (segmento da URL) -> codigo_erp -> id */
  gravados = new Map<string, Map<string, string>>();
  /** Respostas do cancelamento por codigo_erp (FIFO). */
  roteiroCancelamento = new Map<string, Falha[]>();
  idempotencia = new Map<string, { status: number; corpo: unknown }>();
  /** true = imita o WMS antes da migração: embalagem com fator fracionado é recusada em silêncio. */
  fatorInteiroApenas = false;
  /** Embalagens gravadas: "produto:ean" -> fator. */
  embalagensGravadas = new Map<string, number>();
  /** Vínculos opcionais que o gateway descartou em silêncio (referência ainda inexistente). */
  vinculosPerdidos: string[] = [];
  /** Ordem em que cada registro foi gravado: "entidade:codigo". */
  ordemGravacao: string[] = [];
  /** Documentos gravados (como o WMS guarda): entidade -> codigo_erp -> documento. */
  documentos = new Map<string, Map<string, DocumentoWms>>();
  /** Respostas forçadas para os próximos GET de documento (FIFO). */
  roteiroGet: Falha[] = [];
  /** Muda o documento gravado logo antes de responder o próximo GET (FIFO): devolve a cópia alterada. */
  antesDoGet: ((d: DocumentoWms) => Partial<DocumentoWms>)[] = [];
  /** Linhas de itens que a consulta de documento devolve no máximo. */
  maxLinhasConsulta = 1000;
  /** Notas fiscais de saída: código da nota -> dados. */
  notas = new Map<string, { pedido: string; situacao: string; corpo: any }>();
  /** Motivo para o WMS não cancelar sozinho o pedido da nota cancelada. */
  decisaoManual: string | null = null;
  /** Saldo físico por produto; null = consulta de estoque desligada na conexão. */
  estoque: Map<string, number> | null = new Map();
  /** Chamado antes de cada consulta de estoque (movimentação durante a comparação). */
  antesDoEstoque: ((porLista: boolean) => void) | null = null;
  /** Registros por página nas listas (o WMS real aceita até 500). */
  paginaMaxima = 500;
  /** null = WMS sem as rotas do conector (versão antiga). */
  conector: ConectorFalso | null = null;
  /** Estraga os itens recebidos, como se algo mudasse no caminho (quantas vezes). */
  estragarItens = 0;
  /** Produtos inativos no WMS (documento que os cita é recusado inteiro, como na v13). */
  produtosInativos = new Set<string>();

  documento(entidade: 'documentos-saida' | 'documentos-entrada', codigo: string): DocumentoWms | undefined {
    return this.documentos.get(entidade)?.get(codigo);
  }

  private referenciasObrigatoriasFaltando(entidade: string, it: any): string | null {
    for (const [campo, alvo, rotulo] of OBRIGATORIAS[entidade] ?? []) {
      if (it[campo] && !this.gravado(alvo, it[campo])) return `${rotulo} '${it[campo]}' nao encontrado.`;
    }
    if (entidade.startsWith('documentos-')) {
      const faltam = (it.itens ?? []).filter((i: any) => !this.gravado('produtos', i.produto_codigo_erp)).map((i: any) => i.produto_codigo_erp);
      if (faltam.length) return `ITEMS_INVALID: produto(s) nao encontrado(s): ${faltam.join(', ')}`;
    }
    return null;
  }

  async iniciar(): Promise<void> {
    this.servidor = createServer((req, res) => void this.atender(req, res));
    await new Promise<void>((r) => this.servidor.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.servidor.address() as AddressInfo).port}`;
  }

  async parar(): Promise<void> {
    this.servidor.closeAllConnections();
    await new Promise<void>((r) => this.servidor.close(() => r()));
  }

  posts(): Chamada[] {
    return this.chamadas.filter((c) => c.metodo === 'POST' && !c.caminho.startsWith('/connector/'));
  }

  gravado(entidade: string, codigo: string): boolean {
    return this.gravados.get(entidade)?.has(codigo) ?? false;
  }

  private responder(res: ServerResponse, status: number, corpo: unknown, cab: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', ...cab });
    res.end(JSON.stringify(corpo));
  }

  private recusaInstalacao(numero: string): unknown {
    const c = this.conector!;
    const erro = (code: string) => ({ success: false, error: { code, message: `Recusado: ${code}`, details: c.ativa ? { computador: c.ativa.computador } : undefined } });
    if (!numero) return erro('INSTALACAO_OBRIGATORIA');
    if (c.ativa?.numero === numero) return null;
    if (c.desativadas.has(numero)) return erro('INSTALACAO_DESATIVADA');
    return erro(c.ativa ? 'INSTALACAO_SUBSTITUIDA' : 'INSTALACAO_NAO_REGISTRADA');
  }

  private rotaConector(res: ServerResponse, caminho: string, b: any, numero: string): void {
    const c = this.conector;
    if (!c) return this.responder(res, 404, { success: false, error: { code: 'ROUTE_NOT_FOUND', message: 'rota' } });
    if (caminho === '/connector/versao') return this.responder(res, 200, { success: true, data: { versao: c.versao } });
    if (caminho === '/connector/instalacao') {
      if (c.ativa && c.ativa.numero !== b.instalacao_id && !c.trocaLiberada) {
        return this.responder(res, 409, { success: false, error: { code: 'INSTALACAO_ATIVA', message: `O conector desta empresa já roda no computador ${c.ativa.computador}.`, details: { computador: c.ativa.computador } } });
      }
      c.ativa = { numero: b.instalacao_id, computador: b.computador };
      c.trocaLiberada = false;
      c.desativadas.delete(b.instalacao_id);
      return this.responder(res, 200, { success: true, data: { instalacao_id: b.instalacao_id, computador: b.computador } });
    }
    const recusa = this.recusaInstalacao(numero);
    if (recusa) return this.responder(res, 409, recusa);
    c.sinais.push(b);
    for (const r of b.acoes_concluidas ?? []) { c.resultados.push(r); c.acoes = c.acoes.filter((a) => a.id !== r.id); }
    this.responder(res, 200, { success: true, data: { ok: true, proximo_sinal_s: 60, acoes: c.acoes } });
  }

  private async atender(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let texto = '';
    for await (const c of req) texto += c;
    const corpo = texto ? JSON.parse(texto) : null;
    const url = new URL(req.url ?? '/', 'http://x');
    const caminho = url.pathname;
    this.chamadas.push({ metodo: req.method ?? '', caminho: caminho + url.search, corpo, cabecalhos: req.headers });

    if (req.method === 'GET' && caminho === '/health') {
      return this.responder(res, this.saudeOk ? 200 : 503, { success: this.saudeOk, data: { status: this.saudeOk ? 'ok' : 'down' } });
    }
    if (req.headers['x-api-key'] !== this.apiKey) {
      return this.responder(res, 401, { success: false, error: { code: 'AUTH_INVALID', message: 'x-api-key invalida.' } });
    }
    if (caminho.startsWith('/connector/')) return this.rotaConector(res, caminho, corpo, String(req.headers['x-instalacao-id'] ?? ''));
    if (this.conector && req.method !== 'GET') {
      const r = this.recusaInstalacao(String(req.headers['x-instalacao-id'] ?? ''));
      if (r) return this.responder(res, 409, r);
    }
    if (req.method === 'GET') {
      const partesGet = caminho.split('/').filter(Boolean);
      if (partesGet[0] === 'movements' && partesGet[2] && !partesGet[3]) {
        const forcadaGet = this.roteiroGet.shift();
        if (forcadaGet) return this.responder(res, forcadaGet.status, forcadaGet.corpo ?? { success: false, error: { code: 'X', message: 'forcada' } });
        const gravado = this.documento(partesGet[1] as 'documentos-saida', decodeURIComponent(partesGet[2]));
        const ajuste = gravado ? this.antesDoGet.shift() : undefined;
        const d = gravado && ajuste ? { ...gravado, ...ajuste(gravado) } : gravado;
        if (!d || d.status === 99) return this.responder(res, 404, { success: false, error: { code: 'NOT_FOUND', message: 'Doc nao encontrado.' } });
        const itensChave = partesGet[1] === 'documentos-saida' ? 'documento_saida_item' : 'documento_entrada_item';
        return this.responder(res, 200, {
          success: true,
          data: { id: d.id, codigo_erp: d.codigo_erp, id_alteracao: d.id_alteracao, numero_pedido: d.numero_pedido, numero_nota: d.numero_nota, status: d.status,
            [itensChave]: d.itens.slice(0, this.maxLinhasConsulta).map((i) => ({
              id: randomUUID(), produto_id: this.gravados.get('produtos')?.get(i.codigo_erp_produto) ?? randomUUID(), quantidade: i.quantidade,
              // Como no WMS real: só o item de pedido traz o nosso código.
              ...(partesGet[1] === 'documentos-saida' ? { codigo_erp_produto: i.codigo_erp_produto, codigo_erp: i.codigo_erp ?? null } : {}),
            })) },
        });
      }
      const forcadaLista = this.roteiroGet.shift();
      if (forcadaLista) return this.responder(res, forcadaLista.status, forcadaLista.corpo ?? { success: false, error: { code: 'X', message: 'forcada' } }, forcadaLista.cabecalhos);
      const pagina = <T>(todos: T[]) => {
        const de = Number(url.searchParams.get('cursor') ?? 0);
        const n = Math.min(this.paginaMaxima, Number(url.searchParams.get('limit') ?? 100));
        const mais = de + n < todos.length;
        return { linhas: todos.slice(de, de + n), metadata: { paginacao: { limit: n, has_more: mais, next_cursor: mais ? String(de + n) : null } } };
      };
      if (caminho === '/inventory/estoque') {
        if (!this.estoque) return this.responder(res, 403, { success: false, error: { code: 'FORBIDDEN', message: 'Consulta de estoque desligada para esta conexão.' } });
        const codigos = url.searchParams.get('codigos_erp')?.split(',');
        this.antesDoEstoque?.(codigos !== undefined);
        const linha = ([codigo_erp, fisico]: [string, number]) => ({ codigo_erp, descricao: `Produto ${codigo_erp}`, totais: { fisico } });
        if (codigos) {
          if (codigos.length > 100) return this.responder(res, 400, { success: false, error: { code: 'VALIDATION_ERROR', message: 'No máximo 100 códigos por consulta' } });
          const com = codigos.filter((c) => this.estoque!.get(c));
          return this.responder(res, 200, { success: true, data: { itens: com.map((c) => linha([c, this.estoque!.get(c)!])), nao_encontrados: codigos.filter((c) => !this.estoque!.has(c)), sem_saldo: codigos.filter((c) => this.estoque!.get(c) === 0) } });
        }
        const p = pagina([...this.estoque].filter(([, q]) => q > 0).map(linha));
        return this.responder(res, 200, { success: true, data: { itens: p.linhas }, metadata: p.metadata });
      }
      if (partesGet[0] === 'movements' && url.searchParams.has('limit')) {
        const p = pagina([...(this.documentos.get(partesGet[1]!)?.values() ?? [])].filter((d) => d.status !== 99).map((d) => ({ id: d.id, codigo_erp: d.codigo_erp, status: d.status, selo: d.selo ?? null })));
        return this.responder(res, 200, { success: true, data: p.linhas, metadata: p.metadata });
      }
      return this.responder(res, 200, { success: true, data: [] });
    }

    this.emVoo++;
    this.maxEmVoo = Math.max(this.maxEmVoo, this.emVoo);
    try {
      const forcada = this.roteiro.shift();
      const atraso = forcada?.atrasoMs ?? this.atrasoMs;
      if (atraso) await new Promise((r) => setTimeout(r, atraso));
      if (forcada) return this.responder(res, forcada.status, forcada.corpo ?? { success: false, error: { code: 'X', message: 'forcada' } }, forcada.cabecalhos);

      const partes = caminho.split('/').filter(Boolean); // [grupo, entidade, (batch|codigo), (cancel)]
      const entidade = partes[1] ?? '';
      if (partes[3] === 'notas-fiscais') return this.notaFiscal(req.method ?? '', res, decodeURIComponent(partes[2] ?? ''), partes[4] ? decodeURIComponent(partes[4]) : null, corpo);
      if (partes[3] === 'cancel') return this.cancelar(req, res, entidade, decodeURIComponent(partes[2] ?? ''));
      if (partes[2] !== 'batch') return this.responder(res, 404, { success: false, error: { code: 'NOT_FOUND', message: 'rota' } });

      const itens: any[] = corpo?.items;
      const limite = this.limiteForcado ?? LIMITES[entidade] ?? 50;
      if (!Array.isArray(itens) || itens.length === 0) return this.responder(res, 400, { success: false, error: { code: 'VALIDATION_ERROR', message: 'Campo items deve ser um array.' } });
      if (itens.length > limite) return this.responder(res, 400, { success: false, error: { code: 'VALIDATION_ERROR', message: `Max ${limite} itens. Recebido: ${itens.length}.` } });

      const mapa = this.gravados.get(entidade) ?? new Map<string, string>();
      this.gravados.set(entidade, mapa);
      let created = 0, errors = 0;
      const results = itens.map((it) => {
        const extra = it.id_alteracao !== undefined ? { id_alteracao: String(it.id_alteracao) } : {};
        const erro = this.errosPorCodigo.get(it.codigo_erp);
        if (erro) { errors++; return { codigo_erp: it.codigo_erp, ...extra, status: 'error', error: erro }; }
        // Referências obrigatórias: erro (como o gateway real).
        const faltando = this.referenciasObrigatoriasFaltando(entidade, it);
        if (faltando) { errors++; return { codigo_erp: it.codigo_erp, ...extra, status: 'error', error: faltando }; }
        // Referências opcionais: o gateway real grava SEM o vínculo e responde "created".
        for (const [campo, alvo] of OPCIONAIS[entidade] ?? []) {
          if (it[campo] && !this.gravado(alvo, it[campo])) this.vinculosPerdidos.push(`${entidade} ${it.codigo_erp}: ${campo}=${it[campo]}`);
        }
        const chave = `${it.codigo_erp}#${extra.id_alteracao ?? ''}`;
        if (partes[0] === 'movements') {
          // Gravação atômica (v13): produto inativo -> documento inteiro recusado.
          const inativos = (it.itens ?? []).filter((i: any) => this.produtosInativos.has(i.produto_codigo_erp));
          if (inativos.length) {
            errors++;
            return { codigo_erp: it.codigo_erp, ...extra, status: 'error', code: 'ITEMS_INVALID',
              error: `Documento ${it.codigo_erp} recusado: ${inativos.length} de ${(it.itens ?? []).length} item(ns) com erro. Nada foi gravado.`,
              details: inativos.map((i: any) => ({ produto_codigo_erp: i.produto_codigo_erp, codigo: 'PRODUTO_INATIVO' })) };
          }
          // O WMS refaz a conta com o que recebeu.
          if (this.estragarItens > 0) { this.estragarItens--; it.itens = it.itens.slice(0, -1); }
          if (it.selo && calcularSelo(it.itens).codigo !== it.selo.codigo) {
            errors++;
            return { codigo_erp: it.codigo_erp, ...extra, status: 'error', code: 'SELO_DIFERENTE', error: `Documento ${it.codigo_erp} recusado: os itens recebidos não conferem com o selo. Nada foi gravado.` };
          }
          const docs = this.documentos.get(entidade) ?? new Map<string, DocumentoWms>();
          this.documentos.set(entidade, docs);
          const existente = docs.get(it.codigo_erp);
          if (existente?.status === 9 && !this.permiteReenvioCancelado) {
            return { codigo_erp: it.codigo_erp, ...extra, status: 'already_exists', id: existente.id, status_documento: 9 };
          }
          if (existente && existente.status !== 9) {
            return { codigo_erp: it.codigo_erp, ...extra, status: 'already_exists', id: existente.id, status_documento: existente.status };
          }
          // Como fn_preparar_itens_documento: linha com código fica separada; sem código, soma por produto.
          const somados = new Map<string, DocumentoWms['itens'][number]>();
          for (const i of it.itens ?? []) {
            const linha = entidade === 'documentos-saida' && i.codigo_item_erp ? String(i.codigo_item_erp) : null;
            const k = `${i.produto_codigo_erp}#${linha ?? ''}`;
            const atual = somados.get(k);
            if (atual && linha) {
              errors++;
              return { codigo_erp: it.codigo_erp, ...extra, status: 'error', code: 'ITEMS_INVALID', error: 'codigo repetido', details: [{ produto_codigo_erp: i.produto_codigo_erp, codigo: 'CODIGO_ITEM_DUPLICADO' }] };
            }
            somados.set(k, { codigo_erp_produto: i.produto_codigo_erp, codigo_erp: linha, quantidade: (atual?.quantidade ?? 0) + Number(i.quantidade) });
          }
          const doc: DocumentoWms = {
            id: randomUUID(), codigo_erp: it.codigo_erp, id_alteracao: extra.id_alteracao ?? null, status: 0,
            numero_pedido: it.numero_pedido, numero_nota: it.numero_nota,
            itens: [...somados.values()], ...(it.selo ? { selo: it.selo } : {}),
          };
          docs.set(it.codigo_erp, doc);
          mapa.set(chave, doc.id);
          mapa.set(it.codigo_erp, doc.id);
          this.ordemGravacao.push(`${entidade}:${it.codigo_erp}`);
          created++;
          return { codigo_erp: it.codigo_erp, ...extra, status: 'created', id: doc.id, itens: { recebidos: (it.itens ?? []).length, gravados: doc.itens.length, com_erro: 0 } };
        }
        const id = mapa.get(chave) ?? randomUUID();
        mapa.set(chave, id);
        mapa.set(it.codigo_erp, id);
        this.ordemGravacao.push(`${entidade}:${it.codigo_erp}`);
        created++;
        let emb: { processadas: number; erros: number } | undefined;
        if (Array.isArray(it.embalagens)) {
          emb = { processadas: 0, erros: 0 };
          for (const e of it.embalagens) {
            if (!e.ean || !e.fator || !e.embalagem || (this.fatorInteiroApenas && !Number.isInteger(e.fator))) { emb.erros++; continue; }
            this.embalagensGravadas.set(`${it.codigo_erp}:${e.ean}`, e.fator);
            emb.processadas++;
          }
        }
        return { codigo_erp: it.codigo_erp, ...extra, status: 'created', id, ...(emb ? { embalagens: emb } : {}) };
      });
      return this.responder(res, 207, {
        success: true,
        data: { total: itens.length, created, updated: 0, errors, results },
        metadata: { request_id: randomUUID(), timestamp: new Date().toISOString(), processing_ms: 12 },
      });
    } finally {
      this.emVoo--;
    }
  }

  /** Como notas-fiscais.ts do gateway 1.23+: uma nota por requisição, validada campo a campo. */
  private notaFiscal(metodo: string, res: ServerResponse, pedido: string, idNf: string | null, b: any): void {
    const falha = (status: number, code: string, message: string, details?: unknown) => this.responder(res, status, { success: false, error: { code, message, ...(details ? { details } : {}) } });
    const doc = this.documento('documentos-saida', pedido);
    if (!doc || doc.status === 99) return falha(404, 'DOCUMENTO_NAO_ENCONTRADO', `Documento de saida '${pedido}' nao encontrado.`);
    if (metodo === 'PATCH') {
      const n = this.notas.get(idNf ?? '');
      const estranhos = Object.keys(b).filter((k) => !['situacao', 'data_cancelamento', 'protocolo_cancelamento', 'motivo'].includes(k));
      if (estranhos.length || b.situacao !== 'CANCELADA' || !b.data_cancelamento || (b.motivo && b.motivo.length < 15)) return falha(400, 'VALIDATION_ERROR', '1 campo(s) invalido(s).');
      if (!n || n.pedido !== pedido) return falha(404, 'NF_NAO_ENCONTRADA', `NF ${idNf} não encontrada neste documento de saída.`);
      if (Date.parse(b.data_cancelamento) < Date.parse(n.corpo.data_emissao)) return falha(400, 'VALIDATION_ERROR', 'data_cancelamento não pode ser anterior à data de emissão da NF.');
      n.situacao = 'CANCELADA';
      let cancelamento_pedido: unknown;
      if (doc.status !== 9) {
        if ([...this.notas.values()].some((x) => x.pedido === pedido && x.situacao === 'AUTORIZADA')) cancelamento_pedido = { sucesso: false, codigo: 'POSSUI_NF_AUTORIZADA', mensagem: 'refaturado' };
        else if (this.decisaoManual) cancelamento_pedido = { sucesso: false, codigo: 'DECISAO_MANUAL', mensagem: this.decisaoManual };
        else { doc.status = 9; cancelamento_pedido = { sucesso: true, codigo: 'CANCELADO', mensagem: 'ok' }; }
      }
      return this.responder(res, 200, { success: true, data: { codigo_erp: pedido, id_nf: idNf, status: 'updated', situacao: 'CANCELADA', ...(cancelamento_pedido ? { cancelamento_pedido } : {}) } });
    }
    const erros: { campo: string; mensagem: string }[] = [];
    const exigir = (ok: boolean, campo: string) => { if (!ok) erros.push({ campo, mensagem: `${campo} invalido.` }); };
    exigir(['55', '65'].includes(b.modelo), 'modelo');
    exigir(/^\d{1,9}$/.test(b.numero_nf ?? ''), 'numero_nf');
    exigir(/^\d{1,3}$/.test(b.serie ?? ''), 'serie');
    exigir(['AUTORIZADA', 'DENEGADA', 'INUTILIZADA'].includes(b.situacao), 'situacao');
    exigir(!Number.isNaN(Date.parse(b.data_emissao)), 'data_emissao');
    exigir(typeof b.valor_total_nf === 'number' && b.valor_total_nf >= 0, 'valor_total_nf');
    if (erros.length) return falha(400, 'VALIDATION_ERROR', `${erros.length} campo(s) invalido(s) na NF.`, erros);
    if (b.situacao === 'AUTORIZADA' && digitoChave(b.chave_acesso?.slice(0, 43) ?? '') !== b.chave_acesso?.[43]) return falha(422, 'CHAVE_ACESSO_INVALIDA', 'chave_acesso deve ter 44 digitos com digito verificador valido.');
    const antes = this.notas.get(b.codigo_erp_nf);
    if (antes && antes.pedido !== pedido) return falha(409, 'NF_VINCULADA_OUTRO_DOCUMENTO', 'A NF já está registrada em outro documento de saída.');
    if (antes?.situacao === 'CANCELADA') return falha(409, 'SITUACAO_NAO_PERMITIDA', 'A NF já está CANCELADA.');
    this.notas.set(b.codigo_erp_nf, { pedido, situacao: b.situacao, corpo: b });
    return this.responder(res, antes ? 200 : 201, {
      success: true, data: { codigo_erp: pedido, codigo_erp_nf: b.codigo_erp_nf, status: antes ? 'updated' : 'created', id: randomUUID(), situacao: b.situacao, ...(doc.status === 9 ? { avisos: [{ codigo: 'PEDIDO_CANCELADO_NO_WMS', mensagem: 'O documento de saida esta cancelado no WMS; a NF foi registrada mesmo assim.' }] } : {}) },
    });
  }

  private cancelar(req: IncomingMessage, res: ServerResponse, entidade: string, codigo: string): void {
    const chave = String(req.headers['idempotency-key'] ?? '');
    if (chave && this.idempotencia.has(chave)) {
      const r = this.idempotencia.get(chave)!;
      return this.responder(res, r.status, r.corpo);
    }
    const fila = this.roteiroCancelamento.get(codigo);
    const forcada = fila?.shift();
    if (forcada) {
      // RETRY_LATER não é guardado (nada foi alterado); recusas sim.
      if (chave && forcada.status !== 409) this.idempotencia.set(chave, { status: forcada.status, corpo: forcada.corpo });
      return this.responder(res, forcada.status, forcada.corpo, forcada.cabecalhos);
    }
    if (!this.gravado(entidade, codigo)) return this.responder(res, 404, { success: false, error: { code: 'NOT_FOUND', message: 'nao encontrado' } });
    const doc = this.documento(entidade as 'documentos-saida', codigo);
    if (doc) {
      if (doc.status === 9) return this.responder(res, 200, { success: true, data: { codigo_erp: codigo, status: 'already_cancelled', success: true } });
      if (this.cancelamentoDemorado) {
        doc.status = 8;
        return this.responder(res, 200, { success: true, data: { codigo_erp: codigo, status: 'cancellation_in_progress', success: true } });
      }
      doc.status = 9;
    }
    const corpo = { success: true, data: { codigo_erp: codigo, status: 'cancelled', success: true }, metadata: { request_id: randomUUID() } };
    if (chave) this.idempotencia.set(chave, { status: 200, corpo });
    return this.responder(res, 200, corpo);
  }
}
