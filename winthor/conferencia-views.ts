/** Confere, campo a campo, se as views do Winthor têm tudo o que o conector precisa. */
import type { FonteDados } from './oracle/fonte.js';
import { explicarErroOracle } from './oracle/erros.js';
import { VERSAO_VIEWS, VIEWS, type DefinicaoView, type TipoCampo } from './oracle/views.js';

export interface CampoComProblema {
  nome: string;
  /** O que o campo traz. */
  para: string;
  problema: 'falta' | 'tipo';
  /** Só com problema "tipo". */
  esperado?: string;
  encontrado?: string;
}

export interface SituacaoView {
  nome: string;
  titulo: string;
  /** ok: pronta · falta: não existe ou o usuário não enxerga · campos: incompleta · erro: existe e não responde */
  situacao: 'ok' | 'falta' | 'campos' | 'erro';
  campos: CampoComProblema[];
  /** Campos que faltam e o conector ainda não usa. */
  extrasFaltando: string[];
  totalCampos: number;
  mensagem: string;
  ms?: number;
}

export interface ConferenciaViews {
  pronta: boolean;
  views: SituacaoView[];
  /** Filial fixada dentro das views (null = não deu para ler). */
  filialDasViews: string | null;
  /** Versão do script aplicado no banco (null = script anterior à versão 1.3 ou views feitas à mão). */
  versao: { esperada: string; encontrada: string | null; antiga: boolean };
}

const NOME_TIPO: Record<TipoCampo, string> = { numero: 'número', data: 'data' };

function tipoCerto(esperado: TipoCampo, tipoOracle: string): boolean {
  return esperado === 'data' ? /^(DATE|TIMESTAMP)/.test(tipoOracle) : /^(NUMBER|FLOAT|BINARY_|INTEGER)/.test(tipoOracle);
}

/** Filial escrita nos filtros da view: 'codfilial = 'N''. Mais de uma = não dá para afirmar. */
export function filialNoTexto(sql: string): string | null {
  const achadas = new Set([...sql.matchAll(/codfilial\s*\)?\s*=\s*'(\d+)'/gi)].map((m) => m[1]!));
  return achadas.size === 1 ? [...achadas][0]! : null;
}

type Fonte = Pick<FonteDados, 'consultar'>;
type Colunas = Map<string, Map<string, string>>;

async function lerColunas(fonte: Fonte, esquema: string): Promise<Colunas> {
  if (!/^[A-Z][A-Z0-9_$#]{0,127}$/.test(esquema)) throw new Error('Esquema do Winthor inválido.');
  const linhas = await fonte.consultar<{ TABLE_NAME: string; COLUMN_NAME: string; DATA_TYPE?: string }>(
    `SELECT table_name, column_name, data_type FROM all_tab_columns WHERE owner = :owner AND table_name LIKE 'WMS\\_CLT\\_%' ESCAPE '\\'`,
    { owner: esquema },
  );
  const porView: Colunas = new Map();
  for (const c of linhas) {
    if (!porView.has(c.TABLE_NAME)) porView.set(c.TABLE_NAME, new Map());
    porView.get(c.TABLE_NAME)!.set(c.COLUMN_NAME, String(c.DATA_TYPE ?? ''));
  }
  return porView;
}

/** Só pelo dicionário do banco, sem ler a view. */
function avaliar(v: DefinicaoView, colunas: Colunas, esquema: string): SituacaoView {
  const base: SituacaoView = { nome: v.nome, titulo: v.titulo, situacao: 'ok', campos: [], extrasFaltando: [], totalCampos: Object.keys(v.campos).length, mensagem: 'Completa' };
  const existentes = colunas.get(v.nome);
  if (!existentes) return { ...base, situacao: 'falta', mensagem: `View não encontrada em ${esquema}, ou o usuário do conector não tem permissão de leitura nela.` };
  for (const [nome, para] of Object.entries(v.campos)) {
    const tipo = existentes.get(nome);
    const esperado = v.tipos?.[nome];
    if (tipo === undefined) base.campos.push({ nome, para, problema: 'falta' });
    else if (esperado && tipo && !tipoCerto(esperado, tipo)) base.campos.push({ nome, para, problema: 'tipo', esperado: NOME_TIPO[esperado], encontrado: tipo });
  }
  base.extrasFaltando = Object.keys(v.extras).filter((c) => !existentes.has(c));
  if (!base.campos.length) return base;
  const faltam = base.campos.filter((c) => c.problema === 'falta').map((c) => c.nome);
  const tipos = base.campos.filter((c) => c.problema === 'tipo').map((c) => `${c.nome} (é ${c.encontrado}, deveria ser ${c.esperado})`);
  return { ...base, situacao: 'campos', mensagem: [faltam.length ? `Campos ausentes: ${faltam.join(', ')}.` : '', tipos.length ? `Tipo errado: ${tipos.join(', ')}.` : ''].filter(Boolean).join(' ') };
}

export async function conferirViews(fonte: Fonte, esquema: string): Promise<ConferenciaViews> {
  const colunas = await lerColunas(fonte, esquema);
  const views: SituacaoView[] = [];
  for (const v of VIEWS) {
    const s = avaliar(v, colunas, esquema);
    views.push(s);
    if (s.situacao !== 'ok') continue;
    const inicio = Date.now();
    try {
      await fonte.consultar(`SELECT * FROM ${esquema}.${v.nome} WHERE ${v.teste}`, {}, 1);
      s.ms = Date.now() - inicio;
      if (s.ms > 10_000) s.mensagem = `Respondeu, mas devagar (${Math.round(s.ms / 1000)} s). Peça ao responsável pelo banco para ver o plano de execução.`;
    } catch (e) {
      s.situacao = 'erro';
      s.ms = Date.now() - inicio;
      s.mensagem = explicarErroOracle((e as Error).message);
    }
  }

  let filialDasViews: string | null = null;
  let encontrada: string | null = null;
  try {
    const [v] = await fonte.consultar(`SELECT VERSAO, FILIAL FROM ${esquema}.WMS_CLT_VERSAO`, {}, 1);
    encontrada = v?.VERSAO ? String(v.VERSAO) : null;
    filialDasViews = v?.FILIAL ? String(v.FILIAL) : null;
  } catch {
    // script anterior: não tem a view de versão
  }
  const versao = { esperada: VERSAO_VIEWS, encontrada, antiga: encontrada === null || versaoMenor(encontrada, VERSAO_VIEWS) };
  if (filialDasViews === null) try {
    const textos = await fonte.consultar<{ TEXT: unknown }>(`SELECT text FROM all_views WHERE owner = :dono AND view_name IN ('WMS_CLT_PEDIDOS', 'WMS_CLT_PEDIDOS_TODOS')`, { dono: esquema });
    filialDasViews = filialNoTexto(textos.map((t) => String(t.TEXT ?? '')).join('\n'));
  } catch {
    // sem acesso ao texto: a tela não compara
  }
  return { pronta: views.every((v) => v.situacao === 'ok'), views, filialDasViews, versao };
}

/** '1.9' < '1.10'. */
export function versaoMenor(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < Math.max(x!.length, y!.length); i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) < (y![i] ?? 0);
  return false;
}

/** Aviso quando os campos estão completos e o script aplicado é antigo. */
export const textoVersao = (v: ConferenciaViews['versao']): string => (v.antiga
  ? `${v.encontrada ? `As views são da versão ${v.encontrada}` : 'As views não informam a versão'} e este conector pede a ${v.esperada}. Peça para aplicar os scripts 02 e 04 de novo.`
  : `Versão ${v.encontrada}`);

const conferidas = new WeakMap<object, Map<string, number>>();
const VALIDADE_MS = 10 * 60_000;

/**
 * Antes de cada leitura: se falta view ou campo, a rotina para e diz o que falta. Sem isto, um
 * campo ausente viraria informação em branco no WMS.
 */
export async function exigirViews(fonte: Fonte, esquema: string, nomes: string[], agora = Date.now()): Promise<void> {
  const chave = `${esquema}:${nomes.join()}`;
  if ((conferidas.get(fonte)?.get(chave) ?? 0) > agora - VALIDADE_MS) return;
  const colunas = await lerColunas(fonte, esquema);
  const ruins = VIEWS.filter((v) => nomes.includes(v.nome)).map((v) => avaliar(v, colunas, esquema)).filter((v) => v.situacao !== 'ok');
  if (ruins.length) {
    throw new Error(`Falta ajustar no banco: ${ruins.map((v) => `${v.nome} (${v.situacao === 'falta' ? 'não encontrada' : v.mensagem.replace(/\.$/, '')})`).join('; ')}. Nada foi lido. Veja os detalhes em Configurações.`);
  }
  if (!conferidas.has(fonte)) conferidas.set(fonte, new Map());
  conferidas.get(fonte)!.set(chave, agora);
}

/** O que falta, em texto, para mandar à TI ou ao consultor do Winthor. Não leva senha. */
export function relatorioViews(c: ConferenciaViews, v: { esquema: string; filial: string; usuario: string; servidor: string; geradoEm?: Date }): string {
  const ruins = c.views.filter((x) => x.situacao !== 'ok');
  const l: string[] = [
    'CORE LogiTrack - Conector Winthor',
    `Conferência das views do Winthor em ${(v.geradoEm ?? new Date()).toLocaleString('pt-BR')}`,
    '',
    `Banco: ${v.servidor}`,
    `Esquema: ${v.esquema}   Filial: ${v.filial || 'não escolhida'}   Usuário do conector: ${v.usuario}`,
    '',
    ruins.length ? `Situação: ${ruins.length} de ${c.views.length} views precisam de ajuste.` : `Situação: as ${c.views.length} views estão completas.`,
  ];
  if (c.versao.antiga) l.push('', textoVersao(c.versao));
  if (c.filialDasViews && v.filial && c.filialDasViews !== v.filial) l.push('', `ATENÇÃO: as views foram criadas para a filial ${c.filialDasViews}, e a filial escolhida é a ${v.filial}. Crie as views de novo com o script da filial certa.`);
  for (const x of ruins) {
    l.push('', `${x.nome} (${x.titulo})`);
    if (x.situacao === 'falta') l.push('  A view não existe neste esquema, ou o usuário do conector não tem permissão de leitura nela.');
    if (x.situacao === 'erro') l.push(`  A view existe e não responde: ${x.mensagem}`);
    for (const f of x.campos) l.push(f.problema === 'falta' ? `  Falta o campo ${f.nome}: ${f.para}` : `  O campo ${f.nome} é ${f.encontrado} e deveria ser ${f.esperado}: ${f.para}`);
  }
  if (ruins.length) {
    l.push('', 'Como resolver', '  1. Aplicar o script 02_views_wms_clt.sql, que cria as views com todos os campos.', '  2. Aplicar o script 04_usuario_conector.sql, que dá ao usuário do conector a permissão de leitura.', '  3. No aplicativo do conector, clicar em "Conferir de novo".');
  }
  const extras = c.views.filter((x) => x.situacao !== 'falta' && x.extrasFaltando.length);
  if (extras.length) l.push('', 'Campos do script que faltam e não impedem o funcionamento hoje', ...extras.map((x) => `  ${x.nome}: ${x.extrasFaltando.join(', ')}`));
  return l.join('\r\n') + '\r\n';
}
