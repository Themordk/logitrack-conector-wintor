/** Dados inventados para ver as telas no navegador: http://127.0.0.1:1421/?cenario=erro */
import type { RespostaPendencias, StatusGeral } from './tipos';

const min = 60_000;
const agora = Date.now();
const rotina = (nome: string, titulo: string, intervaloMs: number, haMs: number, ms: number, extra = {}) => ({
  nome, titulo, intervaloMs, pausada: false, rodando: false, ultimaEm: agora - haMs, ultimaDuracaoMs: ms, ultimaOkEm: agora - haMs, erro: null, ...extra,
});

const base: StatusGeral = {
  indicador: { nivel: 'atencao', titulo: 'Com pendências', detalhe: '3 documentos precisam de atenção.' },
  servico: 'rodando', erro: null, versaoApp: '0.5.0', computador: 'SRV-INTEGRACAO',
  conector: {
    versao: '0.5.0', fase: 'rodando', mensagem: '', computador: 'SRV-INTEGRACAO', ambiente: 'homologacao', modo: 'normal', configuracao: '', filial: '1', movimentosAtivos: true,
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

export async function simular(comando: string, _args?: Record<string, unknown>): Promise<unknown> {
  await new Promise((r) => setTimeout(r, 100));
  if (comando === 'obter_status') return cenario();
  if (comando === 'obter_pendencias') return pendencias;
  return { ok: true, mensagem: 'Leitura iniciada.' };
}
