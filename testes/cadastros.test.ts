import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cnpjValido, cpfValido, mapearParceiro, mapearProduto, mapearTipoMovimento, arredondar,
  CNPJ_SEM_DOCUMENTO, PARCEIRO_INTERNO,
} from '../winthor/leitores/mapa-cadastros.js';
import { lerCadastros } from '../winthor/leitores/cadastros.js';
import { exportarCsv } from '../winthor/exportar.js';
import { Fila } from '../motor/fila/fila.js';
import { Despachante } from '../motor/envio/despachante.js';
import { HttpTransporte } from '../motor/envio/transporte.js';
import { loggerSilencioso } from '../motor/log.js';
import type { FonteDados, Linha } from '../winthor/oracle/fonte.js';
import { GatewayFalso } from './gateway-falso.js';

// ------------------------------------------------------------------ dados de exemplo (formato das views)

const CNPJ_OK = '11222333000181';   // dígitos verificadores válidos
const CPF_OK = '52998224725';

function parceiroLinha(over: Linha = {}): Linha {
  return {
    ORIGEM: 'CLI', CODIGO_ORIGEM: 10, CODIGO_ERP: 'WTH-CLI-10', TIPO_PARCEIRO: 'CLIENTE', TIPO_PESSOA: 'J',
    CNPJ_CPF: CNPJ_OK, RAZAO_SOCIAL: 'MERCADO BOM PRECO LTDA', NOME_FANTASIA: 'BOM PRECO', ENDERECO: 'RUA A',
    NUMERO: '100', COMPLEMENTO: null, BAIRRO: 'CENTRO', CIDADE: 'FORTALEZA', UF: 'CE', CEP: '60000000',
    ROTA_CODIGO_ERP: 'WTH-ROTA-1', ATIVO: 1, DT_EXCLUSAO: null, ...over,
  };
}

function produtoLinha(over: Linha = {}): Linha {
  return {
    CODIGO_ERP: 'WTH-PROD-889', CODPROD: 889, SKU: '889', DESCRICAO: 'ARROZ TIPO 1 5KG', REFERENCIA: 'ARZ5',
    MARCA: 'MARCA X', CODEPTO: 2, GRUPO_CODIGO_ERP: 'WTH-GRP-2', CODFORNEC: 9, FORNECEDOR_CODIGO_ERP: 'WTH-FORN-9',
    FORNECEDOR_ATIVO: 1, TIPO_CONTROLE: 'UNIDADE', TIPO_SEPARACAO: 'FRACIONADO', UNIDADE_VENDA: 'UN',
    PESO_BRUTO: 5.1, PESO_LIQUIDO: 5, NCM: '10063021', ATIVO: 1, DT_EXCLUSAO: null, ...over,
  };
}

function embalagemLinha(codprod: number, ean: string, fator: number | null, emb = 'UN'): Linha {
  return { CODIGO_ERP: `WTH-EMB-${codprod}-${ean}`, PRODUTO_CODIGO_ERP: `WTH-PROD-${codprod}`, CODPROD: codprod, ORIGEM: 'PCPRODUT_VENDA',
    CODFILIAL_ORIGEM: null, EAN: ean, EAN_ORIGEM: 'EAN', EMBALAGEM: emb, DESCRICAO_EMBALAGEM: emb, FATOR: fator, FATOR_VALIDO: 1,
    PESO_BRUTO: null, PESO_LIQUIDO: null };
}

// ------------------------------------------------------------------ validação de documentos e mapeamento

test('CPF e CNPJ: dígitos verificadores', () => {
  assert.equal(cpfValido(CPF_OK), true);
  assert.equal(cpfValido('52998224724'), false);
  assert.equal(cpfValido('11111111111'), false);
  assert.equal(cnpjValido(CNPJ_OK), true);
  assert.equal(cnpjValido('11222333000182'), false);
  assert.equal(cnpjValido('00000000000000'), false);
  assert.equal(cnpjValido('123'), false);
});

test('parceiro completo vira payload da API sem avisos', () => {
  const m = mapearParceiro(parceiroLinha(), new Set(['WTH-ROTA-1']));
  assert.deepEqual(m.avisos, []);
  assert.equal(m.entidade, 'parceiro');
  assert.deepEqual(JSON.parse(JSON.stringify(m.payload)), {
    codigo_erp: 'WTH-CLI-10', cnpj: CNPJ_OK, razao_social: 'MERCADO BOM PRECO LTDA', nome_fantasia: 'BOM PRECO',
    endereco: 'RUA A', numero: '100', bairro: 'CENTRO', cidade: 'FORTALEZA', estado: 'CE', cep: '60000000',
    tipo_parceiro: 'CLIENTE', rota_codigo_erp: 'WTH-ROTA-1', ativo: true,
  });
});

test('parceiro incompleto: solução segura + avisos (não trava a operação)', () => {
  const m = mapearParceiro(parceiroLinha({ CNPJ_CPF: '123', BAIRRO: null, UF: 'Ceará', ROTA_CODIGO_ERP: 'WTH-ROTA-77', ATIVO: 0 }), new Set(['WTH-ROTA-1']));
  assert.equal(m.payload.cnpj, CNPJ_SEM_DOCUMENTO, 'documento inválido -> identificação técnica (nunca junta parceiros diferentes)');
  assert.equal(m.payload.bairro, 'N/A');
  assert.equal(m.payload.estado, 'N/A');
  assert.equal(m.payload.rota_codigo_erp, undefined, 'rota inexistente não é enviada');
  assert.equal(m.payload.ativo, false);
  assert.deepEqual(m.avisos.map((a) => a.codigo), ['PARCEIRO_SEM_DOCUMENTO', 'PARCEIRO_CADASTRO_INCOMPLETO', 'PARCEIRO_ROTA_INEXISTENTE']);
  assert.match(m.avisos[1]!.mensagem, /Cliente 10 sem bairro, UF/);
  assert.equal(mapearParceiro(parceiroLinha({ CNPJ_CPF: CPF_OK }), new Set()).payload.cnpj, CPF_OK, 'CPF válido passa');
});

test('produto: fornecedor, grupo, embalagens com fator fracionado', () => {
  const ctx = { gruposExistentes: new Set(['WTH-GRP-2']), parceirosExistentes: new Set(['WTH-FORN-9', PARCEIRO_INTERNO]) };
  const m = mapearProduto(produtoLinha({ UNIDADE_VENDA: 'KG' }), [
    embalagemLinha(889, '7890000000012', 12, 'CX'),
    embalagemLinha(889, '7890000000005', 0.5, 'UN'),
    embalagemLinha(889, '7890000000029', 1.0000000001, 'KG'),
  ], ctx);
  assert.deepEqual(m.avisos, []);
  assert.equal(m.payload.parceiro_codigo_erp, 'WTH-FORN-9');
  assert.equal(m.payload.grupo_codigo_erp, 'WTH-GRP-2');
  const embs = m.payload.embalagens as { ean: string; fator: number; embalagem: string }[];
  assert.deepEqual(embs.map((e) => [e.embalagem, e.fator]), [['UN', 0.5], ['KG', 1], ['CX', 12]], 'ordenadas por fator; 0,5 mantido; ruído arredondado');
  assert.equal(arredondar(0.1 + 0.2), 0.3);
});

test('produto com problemas: fornecedor interno, sem grupo, embalagem inválida descartada, avisos', () => {
  const ctx = { gruposExistentes: new Set<string>(), parceirosExistentes: new Set([PARCEIRO_INTERNO]) };
  const m = mapearProduto(produtoLinha({ FORNECEDOR_ATIVO: 0, DESCRICAO: null }), [embalagemLinha(889, '789', 0), embalagemLinha(889, '', 1)], ctx);
  assert.equal(m.payload.parceiro_codigo_erp, PARCEIRO_INTERNO);
  assert.equal(m.payload.grupo_codigo_erp, undefined);
  assert.equal(m.payload.descricao, 'PRODUTO 889');
  assert.deepEqual((m.payload.embalagens as unknown[]).length, 0);
  assert.deepEqual(m.avisos.map((a) => a.codigo).sort(), [
    'EMBALAGEM_FATOR_INVALIDO', 'PRODUTO_GRUPO_INEXISTENTE', 'PRODUTO_SEM_DESCRICAO', 'PRODUTO_SEM_EMBALAGEM', 'PRODUTO_SEM_FORNECEDOR',
  ]);
});

test('tipos de movimento: entrada e saída', () => {
  assert.equal(mapearTipoMovimento({ CODIGO_ERP: 'WTH-TE-E', DIRECAO: 'ENTRADA', DESCRICAO: 'Compra' }).entidade, 'tipo_entrada');
  const s = mapearTipoMovimento({ CODIGO_ERP: 'WTH-TS-REQ', DIRECAO: 'SAIDA', DESCRICAO: 'Requisição', REALIZA_CONFERENCIA: 1 });
  assert.equal(s.entidade, 'tipo_saida');
  assert.equal(s.payload.realiza_conferencia, true);
});

// ------------------------------------------------------------------ leitor com Oracle simulado

class OracleFalso implements FonteDados {
  consultas: string[] = [];
  constructor(public views: Record<string, Linha[]>) {}
  private linhas(sql: string): Linha[] {
    const nome = /FROM\s+\w+\.(WMS_CLT_\w+)/i.exec(sql)?.[1]?.toUpperCase() ?? '';
    this.consultas.push(nome);
    return [...(this.views[nome] ?? [])];
  }
  async consultar<T extends Linha = Linha>(sql: string): Promise<T[]> { return this.linhas(sql) as T[]; }
  async emBlocos<T extends Linha = Linha>(sql: string, _b: Record<string, unknown>, tamanho: number, aoBloco: (l: T[]) => Promise<void>): Promise<number> {
    const todas = this.linhas(sql);
    for (let i = 0; i < todas.length; i += tamanho) await aoBloco(todas.slice(i, i + tamanho) as T[]);
    return todas.length;
  }
  async testarPermissaoMarcacao() {}
  async marcarPedidoConferido() { return { resultado: 'recusado' as const, motivo: 'teste' }; }
  versaoServidor() { return '19'; }
  async fechar() {}
}

function winthorExemplo(): Record<string, Linha[]> {
  return {
    WMS_CLT_TIPOS_MOVIMENTO: [
      { CODIGO_ERP: 'WTH-TE-E', DIRECAO: 'ENTRADA', DESCRICAO: 'Compra', REALIZA_CONFERENCIA: 1 },
      { CODIGO_ERP: 'WTH-TS-VENDA', DIRECAO: 'SAIDA', DESCRICAO: 'Venda', REALIZA_CONFERENCIA: 1 },
    ],
    WMS_CLT_ROTAS: [{ CODIGO_ERP: 'WTH-ROTA-1', CODROTA: 1, DESCRICAO: 'CENTRO', ATIVO: 1 }],
    WMS_CLT_GRUPOS: [{ CODIGO_ERP: 'WTH-GRP-2', CODEPTO: 2, DESCRICAO: 'MERCEARIA', ATIVO: 1 }],
    WMS_CLT_PARCEIROS: [
      parceiroLinha(),
      parceiroLinha({ ORIGEM: 'CLI', CODIGO_ORIGEM: 11, CODIGO_ERP: 'WTH-CLI-11', CNPJ_CPF: null, BAIRRO: null }),
      parceiroLinha({ ORIGEM: 'FORN', CODIGO_ORIGEM: 9, CODIGO_ERP: 'WTH-FORN-9', TIPO_PARCEIRO: 'FORNECEDOR', CNPJ_CPF: '11444777000161', ROTA_CODIGO_ERP: null }),
      parceiroLinha({ ORIGEM: 'INTERNO', CODIGO_ORIGEM: null, CODIGO_ERP: PARCEIRO_INTERNO, CNPJ_CPF: '11222333000262', ROTA_CODIGO_ERP: null }),
    ],
    WMS_CLT_EMBALAGENS: [
      embalagemLinha(889, '7890000000005', 1), embalagemLinha(889, '17890000000002', 12, 'CX'),
      embalagemLinha(900, '7890000000906', 0.5, 'UN'),
    ],
    WMS_CLT_PRODUTOS: [
      produtoLinha(),
      produtoLinha({ CODIGO_ERP: 'WTH-PROD-900', CODPROD: 900, SKU: '900', DESCRICAO: 'QUEIJO KG', UNIDADE_VENDA: 'KG', FORNECEDOR_CODIGO_ERP: null, FORNECEDOR_ATIVO: 0 }),
    ],
  };
}

const cfgOracle = { oracle: { schema: 'WINTHOR' } } as never;

test('leitor: primeira leitura enfileira tudo; segunda sem mudança; correção no Winthor gera nova versão e limpa o aviso', async () => {
  const fila = new Fila(':memory:');
  const views = winthorExemplo();
  const oracle = new OracleFalso(views);
  const r1 = await lerCadastros({ fila, oracle, log: loggerSilencioso, cfg: cfgOracle });
  assert.deepEqual(oracle.consultas, ['WMS_CLT_TIPOS_MOVIMENTO', 'WMS_CLT_ROTAS', 'WMS_CLT_GRUPOS', 'WMS_CLT_PARCEIROS', 'WMS_CLT_EMBALAGENS', 'WMS_CLT_PRODUTOS']);
  assert.equal(r1.parceiro!.novos, 4);
  assert.equal(r1.produto!.novos, 2);
  assert.equal(r1.parceiro!.comAviso, 1);
  assert.equal(r1.produto!.comAviso, 1);
  assert.deepEqual(fila.resumoAvisos().map((a) => `${a.entidade}:${a.codigo}`).sort(), [
    'parceiro:PARCEIRO_CADASTRO_INCOMPLETO', 'parceiro:PARCEIRO_SEM_DOCUMENTO', 'produto:PRODUTO_SEM_FORNECEDOR',
  ]);
  const deps = fila.db.prepare(`SELECT m.chave, d.entidade, d.chave dep FROM mensagem_dependencia d JOIN mensagem m ON m.id = d.mensagem_id WHERE m.entidade = 'produto' ORDER BY 1, 2`).all();
  assert.deepEqual(deps.map((d: any) => `${d.chave}->${d.entidade}:${d.dep}`), [
    'WTH-PROD-889->grupo:WTH-GRP-2', 'WTH-PROD-889->parceiro:WTH-FORN-9',
    'WTH-PROD-900->grupo:WTH-GRP-2', `WTH-PROD-900->parceiro:${PARCEIRO_INTERNO}`,
  ]);

  const r2 = await lerCadastros({ fila, oracle, log: loggerSilencioso, cfg: cfgOracle });
  assert.equal(r2.parceiro!.semMudanca, 4);
  assert.equal(r2.produto!.semMudanca, 2);

  views.WMS_CLT_PARCEIROS![1] = parceiroLinha({ CODIGO_ORIGEM: 11, CODIGO_ERP: 'WTH-CLI-11', CNPJ_CPF: CPF_OK });
  views.WMS_CLT_PRODUTOS = views.WMS_CLT_PRODUTOS!.slice(0, 1);
  const r3 = await lerCadastros({ fila, oracle, log: loggerSilencioso, cfg: cfgOracle });
  assert.equal(r3.parceiro!.atualizados, 1);
  assert.deepEqual(fila.resumoAvisos(), [], 'avisos do parceiro corrigido e do produto que saiu da view foram limpos');
  fila.fechar();
});

// ------------------------------------------------------------------ ponta a ponta com o gateway simulado

let gw: GatewayFalso;
let transporte: HttpTransporte;
beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  transporte = new HttpTransporte(gw.url, gw.apiKey, 5_000, null);
});
afterEach(async () => {
  await transporte.fechar();
  await gw.parar();
});

test('ponta a ponta: cadastros lidos do Winthor chegam ao LogiTrack na ordem certa, sem vínculo perdido', async () => {
  const fila = new Fila(':memory:');
  await lerCadastros({ fila, oracle: new OracleFalso(winthorExemplo()), log: loggerSilencioso, cfg: cfgOracle });
  await new Despachante({ fila, transporte, log: loggerSilencioso }).processarAteOcioso();
  const naoEnviados = fila.db.prepare(`SELECT entidade, chave, estado, erro_mensagem FROM mensagem WHERE estado <> 'ENVIADO'`).all();
  assert.deepEqual(naoEnviados, []);
  assert.deepEqual(gw.vinculosPerdidos, []);
  const pos = (x: string) => gw.ordemGravacao.indexOf(x);
  assert.ok(pos(`parceiros:${PARCEIRO_INTERNO}`) < pos('produtos:WTH-PROD-900'), 'fornecedor interno antes do produto que usa ele');
  assert.ok(pos('rotas:WTH-ROTA-1') < pos('parceiros:WTH-CLI-10'));
  assert.equal(gw.embalagensGravadas.get('WTH-PROD-900:7890000000906'), 0.5, 'fator fracionado chegou como 0,5');
  fila.fechar();
});

test('fator fracionado: hoje o WMS recusa e gera aviso; depois do ajuste, "reenviar" manda de novo e a embalagem é aceita', async () => {
  const fila = new Fila(':memory:');
  const oracle = new OracleFalso(winthorExemplo());
  const d = new Despachante({ fila, transporte, log: loggerSilencioso });
  gw.fatorInteiroApenas = true; // WMS atual (fator inteiro)
  await lerCadastros({ fila, oracle, log: loggerSilencioso, cfg: cfgOracle });
  await d.processarAteOcioso();
  const produto900 = () => fila.db.prepare(`SELECT estado, aviso FROM mensagem WHERE chave = 'WTH-PROD-900' ORDER BY id DESC LIMIT 1`).get() as { estado: string; aviso: string | null };
  assert.equal(produto900().estado, 'ENVIADO');
  assert.match(produto900().aviso!, /1 embalagem\(ns\) recusada/);
  assert.equal(gw.embalagensGravadas.has('WTH-PROD-900:7890000000906'), false);

  gw.fatorInteiroApenas = false; // migração aplicada no WMS
  assert.equal(fila.esquecerRegistros({ entidade: 'produto', avisoContem: 'embalagem', usuario: 'teste' }), 1, 'só o produto com embalagem recusada');
  const r = await lerCadastros({ fila, oracle, log: loggerSilencioso, cfg: cfgOracle });
  assert.equal(r.produto!.novos, 1);
  assert.equal(r.produto!.semMudanca, 1);
  await d.processarAteOcioso();
  assert.equal(produto900().aviso, null);
  assert.equal(gw.embalagensGravadas.get('WTH-PROD-900:7890000000906'), 0.5);
  fila.fechar();
});

test('planilhas de conferência: CSV para Excel com avisos, embalagens e códigos longos como texto', async () => {
  const fila = new Fila(':memory:');
  await lerCadastros({ fila, oracle: new OracleFalso(winthorExemplo()), log: loggerSilencioso, cfg: cfgOracle });
  const pasta = mkdtempSync(join(tmpdir(), 'csv-'));
  try {
    const arquivos = exportarCsv(fila, pasta);
    assert.deepEqual(readdirSync(pasta).sort(), ['avisos-saneamento.csv', 'embalagem.csv', 'grupo.csv', 'parceiro.csv', 'produto.csv', 'rota.csv', 'tipo_entrada.csv', 'tipo_saida.csv']);
    assert.equal(arquivos.find((a) => a.arquivo.endsWith('parceiro.csv'))!.linhas, 4);
    const parc = readFileSync(join(pasta, 'parceiro.csv'), 'utf8');
    assert.ok(parc.startsWith('﻿situacao_fila;codigo_erp;cnpj;'), 'BOM + ponto e vírgula');
    assert.match(parc, /WTH-CLI-11;="00000000000000";.*N\/A.*sem CPF\/CNPJ/);
    const emb = readFileSync(join(pasta, 'embalagem.csv'), 'utf8');
    assert.match(emb, /WTH-PROD-900;WTH-EMB-900-7890000000906;="7890000000906";0,5;UN/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
    fila.fechar();
  }
});
