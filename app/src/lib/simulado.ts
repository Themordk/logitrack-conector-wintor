/** Dados inventados para ver as telas no navegador: http://127.0.0.1:1421/?cenario=erro */
import type { DadosConfiguracao, RespostaConfiguracao, RespostaTeste, ResultadoViews, SituacaoView } from './configuracao';
import type { DetalheDocumento, Documento, GrupoConciliacao, GrupoPendencias, StatusGeral } from './tipos';

const min = 60_000;
const agora = Date.now();
/** Hoje às 03:00 (ou ontem, para quem abre de madrugada). */
const as3 = (() => { const d = new Date(); d.setHours(3, 0, 0, 0); return d.getTime() > agora ? d.getTime() - 1440 * min : d.getTime(); })();
const rotina = (nome: string, titulo: string, intervaloMs: number, haMs: number, ms: number, extra = {}) => ({
  nome, titulo, intervaloMs, horario: null as string | null, pausada: false, rodando: false, ultimaEm: agora - haMs, ultimaDuracaoMs: ms, ultimaOkEm: agora - haMs, erro: null, ...extra,
});

const base: StatusGeral = {
  indicador: { nivel: 'atencao', titulo: 'Com pendências', detalhe: '29 registros precisam de atenção.' },
  servico: 'rodando', erro: null, versaoApp: '0.8.0', computador: 'SRV-INTEGRACAO',
  conector: {
    versao: '0.8.0', fase: 'rodando', mensagem: '', computador: 'SRV-INTEGRACAO', ambiente: 'homologacao', modo: 'normal', configuracao: '', filial: '1', movimentosAtivos: true,
    oracle: { conectado: true, versao: '19.18.0.0.0', erro: null, desde: agora - 300 * min },
    wms: { conectado: true, chaveRecusada: false, pausadoPorFalha: false },
    vinculo: { situacao: 'ativo', codigo: null, mensagem: null, outroComputador: null, desde: agora - 300 * min, ultimoSinalEm: agora - 2 * min, versaoNova: '0.8.1' },
    fila: { aguardando: 4, emQuarentena: 26, pendencias: 3, conferenciasPendentes: 1, notasEmObservacao: 2, maisAntigaMs: 40_000 },
    hoje: { enviados: 1284, conferidos: 212, documentos: 213, documentosConferidos: 212, ultimoEnvioEm: agora - 20_000 },
    rotinas: [
      rotina('cadastros', 'Cadastros', 15 * min, 6 * min, 21_000),
      rotina('pedidos', 'Pedidos e requisições', min, 25_000, 640),
      rotina('situacao-pedidos', 'Cancelamento e mudança de pedidos', 2 * min, 70_000, 900),
      rotina('nf-entrada', 'Notas de entrada', 2 * min, 95_000, 1800),
      rotina('nota-saida', 'Notas de saída', 2 * min, 50_000, 700),
      rotina('conciliacao', 'Conciliação com o WMS', 1440 * min, agora - as3, 212_000, { horario: '03:00' }),
    ],
    diferencas: 19,
    ultimaCopiaEm: agora - 8 * 60 * min, fuso: { fuso: 'America/Sao_Paulo', sistema: 'America/Sao_Paulo', igual: true },
  },
};

function cenario(): StatusGeral {
  const c = base.conector!;
  switch (new URLSearchParams(location.search).get('cenario')) {
    case 'parado': return { ...base, servico: 'parado', conector: null, indicador: { nivel: 'erro', titulo: 'Serviço parado', detalhe: '' } };
    case 'configurar': return {
      ...base, indicador: { nivel: 'atencao', titulo: 'Falta configurar', detalhe: '' },
      conector: { versao: c.versao, fase: 'aguardando_configuracao', mensagem: 'O conector está instalado e ainda não foi configurado.', computador: c.computador, ambiente: null, modo: null, configuracao: 'C:\\ProgramData\\CORE LogiTrack\\Conector Winthor\\config\\conector.json' },
    };
    case 'erro': return {
      ...base, indicador: { nivel: 'erro', titulo: 'Sem o Winthor', detalhe: '' },
      conector: { ...c, oracle: { conectado: false, versao: null, erro: 'Servidor Oracle não respondeu na porta informada (listener desligado ou firewall).', desde: agora - 12 * min }, fila: { ...c.fila!, pendencias: 0, emQuarentena: 0 } },
    };
    case 'outro': return {
      ...base, indicador: { nivel: 'erro', titulo: 'Outro computador', detalhe: '' },
      conector: { ...c, wms: { ...c.wms!, conectado: false }, vinculo: { ...c.vinculo!, situacao: 'recusado', codigo: 'INSTALACAO_SUBSTITUIDA', outroComputador: 'SRV-NOVO' } },
    };
    case 'bom': return { ...base, indicador: { nivel: 'ok', titulo: 'Funcionando', detalhe: '' }, conector: { ...c, ambiente: 'producao', fila: { ...c.fila!, aguardando: 0, pendencias: 0, emQuarentena: 0, notasEmObservacao: 0 }, diferencas: 0 } };
    default: return base;
  }
}

const pend = (codigo: string, tipo: GrupoPendencias['tipo'], titulo: string, quem: string, fazer: string, acao: GrupoPendencias['acao'], itens: [string, string | null, string, number][], total = itens.length): GrupoPendencias => ({
  codigo, tipo, titulo, quem, fazer, acao, total,
  itens: itens.map(([chave, numero, motivo, ha]) => ({ entidade: chave.includes('-PED-') ? 'documento_saida' : chave.includes('-NFE-') ? 'documento_entrada' : 'produto', chave, numero, codigo, motivo, desde: agora - ha * min })),
});

let grupos: GrupoPendencias[] = [
  pend('PEDIDO_FATURADO_FORA_DO_WMS', 'documento', 'Faturado sem a versão nova no WMS', 'supervisor', 'Confira a separação e a expedição deste pedido e marque como resolvido.', 'resolver', [
    ['WTH-PED-48133', '48133', 'O pedido foi alterado e faturado no Winthor antes de a versão nova chegar ao WMS, que está com ele cancelado. Confira a separação e a expedição deste pedido.', 171]]),
  pend('NOTA_CANCELADA_PEDIDO_ABERTO', 'documento', 'Nota cancelada e pedido ainda aberto', 'supervisor', 'Segure a expedição deste pedido. Se ele for faturado de novo ou cancelado no Winthor, o conector avisa o WMS sozinho.', null, [
    ['WTH-NFS-660412', '71188-1', 'A nota 71188-1 foi cancelada no Winthor e o pedido 48102 continua aberto, sem nota nova. O WMS ainda mostra a nota antiga.', 24]]),
  pend('PRODUTO_INATIVO', 'documento', 'Produto inativo no WMS', 'cadastro_cliente', 'Reative o produto ou retire do documento, e tente de novo.', 'tentar', [
    ['WTH-PED-48199', '48199', 'Documento recusado: 1 de 12 itens com erro. Nada foi gravado. Produto 880 está inativo. Reative-o ou retire-o do documento.', 90],
    ['WTH-PED-48204', '48204', 'Documento recusado: 2 de 7 itens com erro. Nada foi gravado. Produto 880 está inativo. Reative-o ou retire-o do documento. Produto 1207 está inativo. Reative-o ou retire-o do documento.', 61],
    ['WTH-NFE-90288', '5498-1', 'Documento recusado: 1 de 40 itens com erro. Nada foi gravado. Produto 1207 está inativo. Reative-o ou retire-o do documento.', 55]]),
  pend('DOCUMENTO_ALTERADO_APOS_ENVIO', 'documento', 'Alterado no Winthor depois de ir ao WMS', 'supervisor', 'Se a conferência já começou, estorne no WMS para o conector trocar a versão, ou acerte a diferença à mão.', 'tentar', [
    ['WTH-PED-48210', '48210', 'Pedido alterado no Winthor depois de aceito pelo WMS. O WMS não deixou cancelar a versão anterior, e continua com ela. A conferência da onda #7 já começou. Estorne a conferência no WMS antes de cancelar o pedido #48210. O conector tenta de novo a cada 30 minutos. Mudou: produto 31 linha 1: WMS 10, Winthor 7.', 42]]),
  pend('CAMPOS_OBRIGATORIOS', 'cadastro', 'Cadastro incompleto', 'cadastro_cliente', 'Complete no Winthor os campos que faltam. Depois de corrigido, o conector lê de novo e envia sozinho.', 'tentar',
    Array.from({ length: 23 }, (_, k) => String(1015 + k * 61)).map((n, k) => [`WTH-PROD-${n}`, null, 'Falta a descrição do produto.', 2000 - k * 3])),
];

const doc = (chave: string, numero: string, parceiro: string, itens: number, grupo: Documento['situacao']['grupo'], rotulo: string, tom: Documento['situacao']['tom'], ha: number): Documento => ({
  entidade: chave.includes('-NFE-') ? 'documento_entrada' : 'documento_saida', chave, numero, parceiro, itens, situacao: { grupo, rotulo, tom }, atualizadoEm: agora - ha * min,
});
const conferido = ['conferido', 'Conferido no WMS', 'success'] as const;
const documentos: Documento[] = [
  doc('WTH-PED-48231', '48231', 'WTH-CLI-1180', 6, 'andamento', 'Conferindo', 'info', 0.2),
  doc('WTH-PED-48230', '48230', 'WTH-CLI-402', 18, 'andamento', 'Na fila', 'warning', 0.4),
  doc('WTH-PED-48229', '48229', 'WTH-CLI-77', 3, ...conferido, 2),
  doc('WTH-NFE-90317', '5530-1', 'WTH-FORN-61', 150, 'andamento', 'Em observação', 'warning', 2),
  doc('WTH-REQ-812', '812', 'WTH-INTERNO', 4, ...conferido, 6),
  doc('WTH-PED-48226', '48226', 'WTH-CLI-1180', 11, 'andamento', 'Reenviando', 'warning', 9),
  doc('WTH-NFE-90311', '5521-1', 'WTH-FORN-18', 120, ...conferido, 14),
  doc('WTH-PED-48221', '48221', 'WTH-CLI-950', 9, 'cancelado', 'Cancelado', 'neutral', 21),
  doc('WTH-PED-48210', '48210', 'WTH-CLI-233', 12, 'atencao', 'Precisa de atenção', 'danger', 42),
  doc('WTH-PED-48204', '48204', 'WTH-CLI-515', 7, 'atencao', 'Recusado', 'danger', 61),
  doc('WTH-PED-48199', '48199', 'WTH-CLI-233', 12, 'atencao', 'Recusado', 'danger', 90),
  ...Array.from({ length: 60 }, (_, k) => doc(`WTH-PED-${48198 - k}`, String(48198 - k), `WTH-CLI-${100 + ((k * 37) % 900)}`, 1 + ((k * 7) % 30), ...conferido, 95 + k * 4)),
];

function detalhe(chave: string): DetalheDocumento {
  const d = documentos.find((x) => x.chave === chave) ?? doc(chave, chave.split('-').pop()!, 'WTH-CLI-233', 12, 'atencao', 'Precisa de atenção', 'danger', 42);
  const t = d.atualizadoEm;
  const inicio: DetalheDocumento['eventos'] = [
    { em: t - 58 * min, titulo: 'Marcado como importado no Winthor', tom: 'success' }, { em: t - 58 * min, titulo: 'Conferido item a item no WMS', tom: 'success' },
    { em: t - 58.2 * min, titulo: 'Aceito pelo WMS', tom: 'success' }, { em: t - 59 * min, titulo: 'Lido no Winthor', detalhe: `${d.itens} ${d.itens === 1 ? 'item' : 'itens'}, colocado na fila`, tom: 'neutral' },
  ];
  return {
    ...d,
    eventos: chave === 'WTH-PED-48210' ? [
      { em: t, titulo: 'Pendência aberta', tom: 'danger' },
      { em: t - min, titulo: 'O WMS não deixou cancelar', detalhe: 'A conferência da onda #7 já começou. Estorne a conferência no WMS antes de cancelar o pedido #48210.', tom: 'warning' },
      { em: t - 2 * min, titulo: 'Cancelamento pedido ao WMS', detalhe: 'Pedido alterado no Winthor. A versão nova será enviada em seguida.', tom: 'neutral' }, ...inicio] : chave === 'WTH-PED-48198' ? [
      { em: t, titulo: 'Nota 71204-1 registrada no WMS', tom: 'success' }, { em: t - min, titulo: 'Faturado no Winthor', tom: 'neutral' }, ...inicio] : inicio,
    itensDetalhe: Array.from({ length: d.itens ?? 1 }, (_, k) => ({ produto: `WTH-PROD-${k === 0 ? 31 : k === 1 ? 31 : 40 + k * 113}`, linha: String(k + 1), quantidade: k === 0 ? 10 : k === 1 ? 2 : 1 + ((k * 5) % 24) })),
  };
}

const con = (codigo: string, titulo: string, fazer: string, itens: [string, string, string, number, number?, number?][], total = itens.length): GrupoConciliacao => ({
  codigo, titulo, quem: 'supervisor', fazer, total,
  itens: itens.map(([chave, numero, detalhe, dias, noErp, noWms]) => ({ entidade: chave.includes('-PED-') ? 'documento_saida' : chave.includes('-NFE-') ? 'documento_entrada' : 'produto', chave, numero, detalhe, noErp: noErp ?? null, noWms: noWms ?? null, conhecido: !detalhe.includes('não chegou a enviar'), desde: as3 - dias * 1440 * min })),
});
const diferencas: GrupoConciliacao[] = [
  con('FALTA_NO_WMS', 'Está no Winthor e falta no WMS', 'Se a mercadoria já saiu ou entrou, acerte o estoque no WMS. Se não, chame o suporte LogiTrack para enviar o documento de novo.', [
    ['WTH-PED-48057', '48057', 'Já faturado no Winthor e não está no WMS. O conector não chegou a enviar.', 0]]),
  con('SO_NO_WMS', 'Só vale no WMS', 'Cancele o documento no WMS. Se a separação ou a conferência já começou, estorne antes.', [
    ['WTH-PED-47990', '47990', 'Cancelado no Winthor e continua valendo no WMS.', 1], ['WTH-NFE-90250', '5471-1', 'Não existe mais no Winthor e continua valendo no WMS.', 0]]),
  con('ITENS_DIFERENTES', 'Itens diferentes', 'Compare o documento nos dois sistemas e acerte o que estiver errado.', [
    ['WTH-NFE-90288', '5498-1', 'Produto 40: WMS 118, Winthor 120; produto 1207: WMS não tem (Winthor 24)', 0]]),
  con('ESTOQUE_DIFERENTE', 'Estoque diferente', 'Conte o produto no depósito e acerte o sistema que estiver errado.', ([
    ['31', 'ARROZ TIPO 1 5 KG', 1240, 1180, 2], ['1207', 'CAFE TORRADO 250 G', 0, 48, 0], ['880', 'OLEO DE SOJA 900 ML', 360, 336, 5], ['153', 'FEIJAO CARIOCA 1 KG', 512, 530, 1], ['266', 'ACUCAR CRISTAL 1 KG', 90, 102, 0],
    ['379', 'SAL REFINADO 1 KG', 44, 36, 0], ['492', 'QUEIJO MUSSARELA PECA', 38.42, 35.9, 3], ['605', 'LEITE EM PO 400 G', 72, 70, 0], ['718', 'MACARRAO 500 G', 15, 16, 0], ['831', 'BISCOITO MAISENA 400 G', 200, 199, 0],
    ['944', 'VINAGRE 750 ML', 61, 60, 0], ['1057', 'FARINHA DE MANDIOCA 1 KG', 33, 34, 0], ['1170', 'EXTRATO DE TOMATE 340 G', 120, 119, 1], ['1283', 'SABAO EM BARRA 1 KG', 8, 9, 0], ['1396', 'DETERGENTE 500 ML', 27, 28, 0],
  ] as [string, string, number, number, number][]).map(([n, nome, w, l, d]) => [`WTH-PROD-${n}`, n, nome, d, w, l])),
];

const oracleVazio = { servidor: '', porta: 1521, servico: '', usuario: 'LOGITRACK_CONECTOR', senha: '', connectString: '', schema: '', filial: '', modoThick: false, libDir: '' };
const configuracao = (): RespostaConfiguracao => ({
  ok: true, existe: false, temSenha: false, temChave: false, urlProducao: 'https://wms.exemplo/integration-gateway', instantClient: [],
  dados: {
    oracle: oracleVazio, wms: { ambiente: 'producao', urlBase: 'https://wms.exemplo/integration-gateway', chave: '', proxy: '' }, modo: 'simulacao', fuso: 'America/Fortaleza',
    movimentos: { ativo: false, dataCorte: '', intervaloPedidosSeg: 60, intervaloSituacaoSeg: 120, intervaloNfSeg: 120, intervaloNotaSaidaSeg: 120 }, cadastros: { intervaloMin: 15 }, expediente: { ativo: false, inicio: '06:00', fim: '20:00', intervaloForaMin: 15 }, conciliacao: { ativa: true, horario: '03:00', dias: 3, estoque: false },
  },
});

/** Servidor "antigo", "fora" ou senha "errada" mostram os erros; usuário SYSTEM mostra as views completas. */
function testar(rotina: string, corpo: { oracle?: DadosConfiguracao['oracle']; wms?: DadosConfiguracao['wms'] }): RespostaTeste<unknown> {
  if (rotina === 'testar-wms') return { ok: true, resultado: corpo.wms!.chave === 'errada' ? { conectado: false, codigo: 'CHAVE', mensagem: 'O WMS recusou a chave. Confira se ela foi copiada inteira, se está ativa e se é deste ambiente.' } : { conectado: true, mensagem: 'O WMS aceitou a chave.' } };
  const o = corpo.oracle!;
  if (rotina === 'testar-oracle') {
    if (o.servidor === 'antigo' && !o.modoThick) return { ok: true, resultado: { conectado: false, codigo: 'SENHA_FORMATO_ANTIGO', mensagem: 'O servidor respondeu, mas este banco usa um formato antigo de senha. Para ele, o conector precisa do Oracle Instant Client de 64 bits.' } };
    if (o.senha === 'errada') return { ok: true, resultado: { conectado: false, codigo: 'SENHA', mensagem: 'Usuário ou senha do Oracle incorretos. (ORA-01017: invalid username/password; logon denied)' } };
    return { ok: true, resultado: { conectado: true, mensagem: 'Conexão feita.', connectString: 'x', versao: '19.18.0.0.0', usuarioAdministrador: o.usuario === 'SYSTEM', esquemas: [{ nome: 'WINTHOR', temViews: true, filiais: [] }] } };
  }
  const completas = o.usuario === 'SYSTEM';
  const view = (nome: string, titulo: string, totalCampos: number, extra: Partial<SituacaoView> = {}): SituacaoView => ({ nome: `WMS_CLT_${nome}`, titulo, situacao: 'ok', campos: [], extrasFaltando: [], totalCampos, mensagem: 'Completa', ...(completas ? {} : extra) });
  const resultado: ResultadoViews = {
    pronta: completas, filialDasViews: '1', versao: { esperada: '1.3', encontrada: completas ? '1.3' : '1.2', antiga: !completas }, podeMarcar: completas, mensagemMarcacao: 'O conector ainda não pode marcar o pedido como importado no Winthor (tabela PCPEDC, campos LOCALIZACAOPEDIDO e DTWMS). O usuário não tem a permissão necessária.',
    views: [
      view('TIPOS_MOVIMENTO', 'Tipos de entrada e de saída', 5), view('ROTAS', 'Rotas de entrega', 4), view('GRUPOS', 'Grupos de produtos (departamentos)', 4),
      view('PARCEIROS', 'Clientes, fornecedores e a própria filial', 16), view('PRODUTOS', 'Produtos', 15), view('EMBALAGENS', 'Embalagens e códigos de barras', 9),
      view('NFENT', 'Notas de entrada', 15, { situacao: 'campos', campos: [
        { nome: 'QTD_ITENS', para: 'Quantidade de itens, usada para conferir se todos vieram', problema: 'falta' },
        { nome: 'DATA_ENTRADA', para: 'Data de entrada', problema: 'tipo', esperado: 'data', encontrado: 'VARCHAR2' }] }),
      view('NFENT_ITEM', 'Itens das notas de entrada', 6), view('PEDIDOS', 'Pedidos de venda e requisições', 16), view('PEDIDOS_ITEM', 'Itens dos pedidos', 6),
      view('PEDIDOS_TODOS', 'Pedidos já importados ou faturados, para reenvio e conciliação', 13), view('ESTOQUE', 'Saldo de estoque, para a conciliação', 4), view('NFSAIDA', 'Notas fiscais de saída dos pedidos', 12),
      view('PEDIDOS_SITUACAO', 'Cancelamento e mudança dos pedidos', 10, { situacao: 'falta', mensagem: 'View não encontrada em WINTHOR, ou o usuário do conector não tem permissão de leitura nela.' }),
    ],
  };
  return { ok: true, resultado, relatorio: 'relatório' };
}

export async function simular(comando: string, args?: Record<string, unknown>): Promise<unknown> {
  await new Promise((r) => setTimeout(r, 100));
  if (comando === 'obter_status') return cenario();
  if (comando === 'obter_pendencias') return ['bom', 'vazio'].includes(new URLSearchParams(location.search).get('cenario') ?? '') ? { ok: true, grupos: [], total: 0 } : { ok: true, grupos, total: grupos.reduce((t, g) => t + g.total, 0) };
  if (comando === 'listar_documentos') {
    const f = args as { busca: string; tipo: string; grupo: string; limite: number };
    const lista = documentos.filter((d) => (!f.busca || d.numero === f.busca || d.numero?.startsWith(`${f.busca}-`)) && (!f.tipo || d.chave.includes(`-${f.tipo}-`)) && (!f.grupo || d.situacao.grupo === f.grupo));
    return { ok: true, documentos: lista.slice(0, f.limite), total: lista.length, cortado: false };
  }
  if (comando === 'detalhar_documento') {
    const chave = String(args!.chave);
    return { ok: true, documento: detalhe(chave), pendencias: grupos.map((g) => ({ ...g, itens: g.itens.filter((i) => i.chave === chave) })).filter((g) => g.itens.length).map((g) => ({ ...g, total: 1 })) };
  }
  if (comando === 'resolver_pendencia') {
    const a = args!.alvo as { codigo: string };
    grupos = grupos.filter((g) => g.codigo !== a.codigo);
    return { ok: true, mensagem: 'Pendência resolvida.' };
  }
  if (comando === 'tentar_de_novo') return { ok: true, mensagem: 'Tentando de novo agora.' };
  if (comando === 'salvar_planilha_conciliacao') return { ok: true, arquivo: 'C:\\Users\\voce\\Documents\\CORE LogiTrack - Conector Winthor\\conciliacao-2026-12-28-0912.csv' };
  if (comando === 'obter_conciliacao') {
    const c = new URLSearchParams(location.search).get('cenario');
    const base = { ok: true, simulacao: c === 'simulacao', ligada: true, horario: '03:00', tipos: c === 'simulacao' ? [] : c === 'sem-estoque' ? ['documentos'] : ['documentos', 'estoque'] };
    if (c === 'simulacao' || c === 'primeira') return { ...base, documentos: null, estoque: null, grupos: [] };
    const zero = c === 'bom';
    return {
      ...base, documentos: { em: as3 + 3 * min, desde: as3 - 3 * 1440 * min, conferidos: 1318, aCaminho: 3, diferencas: zero ? 0 : 4 },
      estoque: c === 'sem-estoque' ? null : { em: as3 + 4 * min, desde: null, conferidos: 3412, aCaminho: 0, diferencas: zero ? 0 : 15 },
      grupos: zero ? [] : diferencas.filter((g) => c !== 'sem-estoque' || g.codigo !== 'ESTOQUE_DIFERENTE'),
    };
  }
  if (comando === 'fazer_diagnostico') {
    await new Promise((r) => setTimeout(r, 900));
    const ok = (grupo: string, item: string, detalhe: string) => ({ grupo, item, situacao: 'OK' as const, detalhe });
    return { ok: true, itens: [
      ok('Máquina', 'Versão do conector', '0.8.0 · ambiente homologacao · modo normal'), { grupo: 'Máquina', item: 'Espaço em disco', situacao: 'AVISO', detalhe: '6.2 GB livres (recomendado: 10 GB)' }, ok('Máquina', 'Fila local', '14 pendentes · 26 em quarentena'),
      ok('Oracle', 'Conexão', 'srv-erp:1521/WINT · Oracle 19.18'), ok('Oracle', 'Permissão para marcar pedido (PCPEDC)', 'Permitido'),
      { grupo: 'Views', item: 'Versão das views', situacao: 'AVISO', detalhe: 'As views são da versão 1.2 e este conector pede a 1.3. Peça para aplicar os scripts 02 e 04 de novo.' },
      ...Array.from({ length: 13 }, (_, i) => ok('Views', `View ${i + 1}`, 'Completa')), { grupo: 'Views', item: 'WMS_CLT_NFSAIDA', situacao: 'FALHA', detalhe: 'View não encontrada em WINTHOR, ou o usuário do conector não tem permissão de leitura nela. Aplique o script 02_views_wms_clt.sql.' },
      ok('LogiTrack', 'API no ar (/health)', 'Respondeu'), ok('LogiTrack', 'API Key', 'Aceita pelo LogiTrack.'),
    ] };
  }
  if (comando === 'listar_acoes') return { ok: true, acoes: [
    { em: agora - 24 * min, usuario: 'maria.lima', titulo: 'Marcou como resolvido', detalhes: ['Pedido 48133. Conferi com a expedição, saiu completo'] },
    { em: agora - 70 * min, usuario: 'carlos.ti', titulo: 'Alterou a configuração', detalhes: ['Intervalo dos pedidos novos: de 60 s para 30 s', 'Senha do banco: alterada'] },
    { em: agora - 1500 * min, usuario: 'carlos.ti', titulo: 'Pausou uma rotina', detalhes: ['Notas de entrada'] },
  ] };
  if (comando === 'ler_configuracao') return configuracao();
  if (comando === 'testar_configuracao') return testar(String(args!.rotina), args!.corpo as Parameters<typeof testar>[1]);
  if (comando === 'salvar_material_ti') return { ok: true, pasta: 'C:\\Users\\voce\\Documents\\CORE LogiTrack - Conector Winthor' };
  return { ok: true, mensagem: 'Leitura iniciada.' };
}
