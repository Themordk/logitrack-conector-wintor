/** Dados inventados para ver as telas no navegador: http://127.0.0.1:1421/?cenario=erro */
import type { DadosConfiguracao, RespostaConfiguracao, RespostaTeste, ResultadoViews, SituacaoView } from './configuracao';
import type { RespostaPendencias, StatusGeral } from './tipos';

const min = 60_000;
const agora = Date.now();
const rotina = (nome: string, titulo: string, intervaloMs: number, haMs: number, ms: number, extra = {}) => ({
  nome, titulo, intervaloMs, pausada: false, rodando: false, ultimaEm: agora - haMs, ultimaDuracaoMs: ms, ultimaOkEm: agora - haMs, erro: null, ...extra,
});

const base: StatusGeral = {
  indicador: { nivel: 'atencao', titulo: 'Com pendências', detalhe: '3 documentos precisam de atenção.' },
  servico: 'rodando', erro: null, versaoApp: '0.6.0', computador: 'SRV-INTEGRACAO',
  conector: {
    versao: '0.6.0', fase: 'rodando', mensagem: '', computador: 'SRV-INTEGRACAO', ambiente: 'homologacao', modo: 'normal', configuracao: '', filial: '1', movimentosAtivos: true,
    oracle: { conectado: true, versao: '19.18.0.0.0', erro: null, desde: agora - 300 * min },
    wms: { conectado: true, chaveRecusada: false, pausadoPorFalha: false },
    fila: { aguardando: 4, emQuarentena: 1, pendencias: 2, conferenciasPendentes: 1, notasEmObservacao: 2, maisAntigaMs: 40_000 },
    hoje: { enviados: 1284, conferidos: 212, documentos: 213, documentosConferidos: 212, ultimoEnvioEm: agora - 20_000 },
    rotinas: [
      rotina('cadastros', 'Cadastros', 15 * min, 6 * min, 21_000),
      rotina('pedidos', 'Pedidos e requisições', min, 25_000, 640),
      rotina('situacao-pedidos', 'Cancelamento e mudança de pedidos', 2 * min, 70_000, 900),
      rotina('nf-entrada', 'Notas de entrada', 2 * min, 95_000, 1800),
    ],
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
    case 'bom': return { ...base, indicador: { nivel: 'ok', titulo: 'Funcionando', detalhe: '' }, conector: { ...c, ambiente: 'producao', fila: { ...c.fila!, aguardando: 0, pendencias: 0, emQuarentena: 0, notasEmObservacao: 0 } } };
    default: return base;
  }
}

const pendencias: RespostaPendencias = {
  ok: true,
  pendencias: [
    { entidade: 'documento_entrada', chave: 'WTH-NFE-90311', codigo: 'LEITURA_INCOMPLETA', mensagem: 'NF 5521-1 (transação 90311): o Winthor informa 120 item(ns) e a leitura trouxe 80; não enviada. O conector lê de novo sozinho.', criado_em: agora - 4 * min },
    { entidade: 'documento_saida', chave: 'WTH-PED-48210', codigo: 'DOCUMENTO_ALTERADO_APOS_ENVIO', mensagem: 'Itens alterados no Winthor depois de aceito pelo WMS. Itens: WTH-PROD-31: WMS 10, Winthor 7.', criado_em: agora - 42 * min },
  ],
  quarentena: [{ id: 7, entidade: 'documento_saida', chave: 'WTH-PED-48199', erro_codigo: 'PRODUTO_INATIVO', erro_mensagem: 'Documento recusado: 1 de 12 itens com erro. Nada foi gravado. WTH-PROD-880: PRODUTO_INATIVO', responsavel: 'cadastro_cliente', atualizado_em: agora - 90 * min }],
};

const oracleVazio = { servidor: '', porta: 1521, servico: '', usuario: 'LOGITRACK_CONECTOR', senha: '', connectString: '', schema: '', filial: '', modoThick: false, libDir: '' };
const configuracao = (): RespostaConfiguracao => ({
  ok: true, existe: false, temSenha: false, temChave: false, urlProducao: 'https://wms.exemplo/integration-gateway', instantClient: [],
  dados: {
    oracle: oracleVazio, wms: { ambiente: 'producao', urlBase: 'https://wms.exemplo/integration-gateway', chave: '', proxy: '' }, modo: 'simulacao', fuso: 'America/Fortaleza',
    movimentos: { ativo: false, dataCorte: '', intervaloPedidosSeg: 60, intervaloSituacaoSeg: 120, intervaloNfSeg: 120 }, cadastros: { intervaloMin: 15 },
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
    pronta: completas, filialDasViews: '1', podeMarcar: completas, mensagemMarcacao: 'O conector ainda não pode marcar o pedido como importado no Winthor (tabela PCPEDC, campos LOCALIZACAOPEDIDO e DTWMS). O usuário não tem a permissão necessária.',
    views: [
      view('TIPOS_MOVIMENTO', 'Tipos de entrada e de saída', 5), view('ROTAS', 'Rotas de entrega', 4), view('GRUPOS', 'Grupos de produtos (departamentos)', 4),
      view('PARCEIROS', 'Clientes, fornecedores e a própria filial', 16), view('PRODUTOS', 'Produtos', 15), view('EMBALAGENS', 'Embalagens e códigos de barras', 9),
      view('NFENT', 'Notas de entrada', 15, { situacao: 'campos', campos: [
        { nome: 'QTD_ITENS', para: 'Quantidade de itens, usada para conferir se todos vieram', problema: 'falta' },
        { nome: 'DATA_ENTRADA', para: 'Data de entrada', problema: 'tipo', esperado: 'data', encontrado: 'VARCHAR2' }] }),
      view('NFENT_ITEM', 'Itens das notas de entrada', 6), view('PEDIDOS', 'Pedidos de venda e requisições', 16), view('PEDIDOS_ITEM', 'Itens dos pedidos', 6),
      view('PEDIDOS_SITUACAO', 'Cancelamento e mudança dos pedidos', 10, { situacao: 'falta', mensagem: 'View não encontrada em WINTHOR, ou o usuário do conector não tem permissão de leitura nela.' }),
    ],
  };
  return { ok: true, resultado, relatorio: 'relatório' };
}

export async function simular(comando: string, args?: Record<string, unknown>): Promise<unknown> {
  await new Promise((r) => setTimeout(r, 100));
  if (comando === 'obter_status') return cenario();
  if (comando === 'obter_pendencias') return pendencias;
  if (comando === 'ler_configuracao') return configuracao();
  if (comando === 'testar_configuracao') return testar(String(args!.rotina), args!.corpo as Parameters<typeof testar>[1]);
  if (comando === 'salvar_material_ti') return { ok: true, pasta: 'C:\\Users\\voce\\Documents\\CORE LogiTrack - Conector Winthor' };
  return { ok: true, mensagem: 'Leitura iniciada.' };
}
