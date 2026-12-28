/** Histórico do que as pessoas fizeram e mudaram neste conector, em palavras. */
import type { Fila } from '../motor/fila/fila.js';
import { emPalavras } from '../winthor/orientacoes.js';

type Json = Record<string, any>;
export interface Mudanca { campo: string; de: string; para: string }
export interface Acao { em: number; usuario: string; titulo: string; detalhes: string[] }

const simNao = (v: unknown) => (v === true ? 'sim' : 'não');
const data = (v: unknown) => (typeof v === 'string' && v ? v.split('-').reverse().join('/') : 'sem data');
const com = (unidade: string) => (v: unknown) => `${String(v ?? '?')} ${unidade}`;

/** Caminho no arquivo, nome na tela, valor quando ausente e como escrever. */
const CAMPOS: [string, string, unknown, ((v: unknown) => string)?][] = [
  ['ambiente', 'Ambiente do WMS', 'producao', (v) => (v === 'homologacao' ? 'Homologação' : 'Produção')],
  ['modo', 'Modo', 'normal', (v) => (v === 'simulacao' ? 'Simulação' : 'Enviar ao WMS')],
  ['api.urlBase', 'Endereço do WMS', ''],
  ['oracle.connectString', 'Banco de dados', ''],
  ['oracle.usuario', 'Usuário do banco', ''],
  ['oracle.schema', 'Esquema do Winthor', ''],
  ['oracle.filial', 'Filial', ''],
  ['oracle.modoThick', 'Usar Instant Client', false, simNao],
  ['fuso', 'Fuso da filial', ''],
  ['movimentos.ativo', 'Enviar pedidos e notas', false, simNao],
  ['movimentos.dataCorte', 'Enviar a partir de', null, data],
  ['cadastros.intervaloMin', 'Intervalo dos cadastros', 15, com('min')],
  ['movimentos.intervaloPedidosSeg', 'Intervalo dos pedidos novos', 60, com('s')],
  ['movimentos.intervaloSituacaoSeg', 'Intervalo de cancelamento e mudança', 120, com('s')],
  ['movimentos.intervaloNfSeg', 'Intervalo das notas de entrada', 120, com('s')],
  ['movimentos.intervaloNotaSaidaSeg', 'Intervalo das notas de saída', 120, com('s')],
  ['expediente.ativo', 'Ler menos fora do horário de trabalho', false, simNao],
  ['expediente.inicio', 'Início do horário de trabalho', '06:00'],
  ['expediente.fim', 'Fim do horário de trabalho', '20:00'],
  ['expediente.intervaloForaMin', 'Intervalo fora do horário', 15, com('min')],
  ['conciliacao.ativa', 'Conciliação diária', true, simNao],
  ['conciliacao.horario', 'Horário da conciliação', '03:00'],
  ['conciliacao.dias', 'Dias comparados na conciliação', 3],
  ['conciliacao.estoque', 'Comparar o estoque', false, simNao],
];

const ler = (o: Json, caminho: string): unknown => caminho.split('.').reduce<unknown>((x, k) => (x as Json | undefined)?.[k], o);

/** O que mudou entre dois arquivos de configuração. Senha, chave e proxy nunca aparecem com valor. */
export function compararConfiguracao(antes: Json, depois: Json, segredos: { senha: boolean; chave: boolean }): Mudanca[] {
  const lista: Mudanca[] = [];
  for (const [caminho, campo, padrao, escrever = (v: unknown) => String(v ?? '') || 'vazio'] of CAMPOS) {
    const de = escrever(ler(antes, caminho) ?? padrao);
    const para = escrever(ler(depois, caminho) ?? padrao);
    if (de !== para) lista.push({ campo, de, para });
  }
  if ((ler(antes, 'api.proxy') ?? null) !== (ler(depois, 'api.proxy') ?? null)) lista.push({ campo: 'Proxy', de: '', para: '' });
  if (segredos.senha) lista.push({ campo: 'Senha do banco', de: '', para: '' });
  if (segredos.chave) lista.push({ campo: 'Chave de API do WMS', de: '', para: '' });
  return lista;
}

const TITULOS: Record<string, string> = {
  'alterar-configuracao': 'Alterou a configuração', 'pausar-rotina': 'Pausou uma rotina', 'retomar-rotina': 'Retomou uma rotina', 'tentar-de-novo': 'Tentou de novo',
  'resolver-pendencia': 'Marcou como resolvido', reprocessar: 'Colocou de volta na fila', 'reavaliar-marcacao': 'Refez a conferência', reenviar: 'Mandou reenviar', descartar: 'Descartou da fila', 'reconstruir-fila': 'Recuperou do WMS os documentos já enviados',
};

export function listarAcoes(fila: Fila, limite: number, tituloRotina: (nome: string) => string): Acao[] {
  const linhas = fila.db.prepare('SELECT ts, usuario, comando, filtro, afetados FROM operacao_manual ORDER BY id DESC LIMIT ?').all(limite) as { ts: number; usuario: string; comando: string; filtro: string | null; afetados: number }[];
  return linhas.map((l) => {
    let f: Json = {};
    try { f = (JSON.parse(l.filtro ?? '{}') ?? {}) as Json; } catch { /* registro antigo: mostra só o título */ }
    const detalhes: string[] = [];
    if (Array.isArray(f.mudancas)) for (const m of f.mudancas as Mudanca[]) detalhes.push(m.de || m.para ? `${m.campo}: de ${m.de} para ${m.para}` : `${m.campo}: alterada`.replace('Proxy: alterada', 'Proxy: alterado'));
    if (f.rotina) detalhes.push(tituloRotina(String(f.rotina)));
    if (f.chave) detalhes.push(maiuscula(emPalavras(String(f.chave))) + (f.motivo ? `. ${String(f.motivo)}` : ''));
    else if (l.afetados > 1) detalhes.push(`${l.afetados.toLocaleString('pt-BR')} registros`);
    return { em: l.ts, usuario: l.usuario, titulo: TITULOS[l.comando] ?? l.comando, detalhes };
  });
}

const maiuscula = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
