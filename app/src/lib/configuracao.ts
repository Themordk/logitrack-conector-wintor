/** Dados do assistente de configuração (rotas /v1/configuracao do serviço). */
import type { RespostaAcao } from './tipos';

export interface DadosConfiguracao {
  oracle: {
    servidor: string; porta: number; servico: string; usuario: string; senha: string;
    connectString: string; schema: string; filial: string; modoThick: boolean; libDir: string;
  };
  wms: { ambiente: 'homologacao' | 'producao'; urlBase: string; chave: string; proxy: string };
  modo: 'normal' | 'simulacao';
  fuso: string;
  movimentos: { ativo: boolean; dataCorte: string; intervaloPedidosSeg: number; intervaloSituacaoSeg: number; intervaloNfSeg: number };
  cadastros: { intervaloMin: number };
}

export interface RespostaConfiguracao extends RespostaAcao {
  existe: boolean;
  temSenha: boolean;
  temChave: boolean;
  urlProducao: string;
  instantClient: string[];
  dados: DadosConfiguracao;
}

export interface ResultadoOracle {
  conectado: boolean;
  codigo?: 'SENHA' | 'SENHA_FORMATO_ANTIGO' | 'INSTANT_CLIENT' | 'SERVIDOR' | 'SERVICO' | 'OUTRO';
  mensagem: string;
  connectString?: string;
  versao?: string;
  usuarioAdministrador?: boolean;
  esquemas?: { nome: string; temViews: boolean; filiais: { codigo: string; nome: string }[] }[];
}

export interface SituacaoView {
  nome: string;
  titulo: string;
  situacao: 'ok' | 'falta' | 'campos' | 'erro';
  campos: { nome: string; para: string; problema: 'falta' | 'tipo'; esperado?: string; encontrado?: string }[];
  extrasFaltando: string[];
  totalCampos: number;
  mensagem: string;
}

export interface ResultadoViews {
  pronta: boolean;
  views: SituacaoView[];
  filialDasViews: string | null;
  podeMarcar: boolean;
  mensagemMarcacao: string;
}

export interface ResultadoWms { conectado: boolean; codigo?: string; mensagem: string }

export type RespostaTeste<T> = RespostaAcao & { resultado?: T };

export const FUSOS: [string, string][] = [
  ['America/Sao_Paulo', 'Brasília (Sul, Sudeste, DF, GO e TO)'],
  ['America/Fortaleza', 'Fortaleza (CE, RN, PB, PI e MA)'],
  ['America/Recife', 'Recife (PE)'],
  ['America/Maceio', 'Maceió (AL e SE)'],
  ['America/Bahia', 'Salvador (BA)'],
  ['America/Belem', 'Belém (PA e AP)'],
  ['America/Cuiaba', 'Cuiabá (MT)'],
  ['America/Campo_Grande', 'Campo Grande (MS)'],
  ['America/Manaus', 'Manaus (AM)'],
  ['America/Porto_Velho', 'Porto Velho (RO)'],
  ['America/Boa_Vista', 'Boa Vista (RR)'],
  ['America/Rio_Branco', 'Rio Branco (AC)'],
];

/** O que ainda impede salvar; vazio = pode salvar. */
export function faltaParaSalvar(d: DadosConfiguracao, wmsTestado: boolean, bancoTestado: boolean): string[] {
  const f: string[] = [];
  if (!bancoTestado) f.push('Teste a conexão com o banco.');
  if (!d.oracle.schema) f.push('Escolha o esquema do Winthor.');
  if (!/^\d+$/.test(d.oracle.filial)) f.push('Informe o número da filial.');
  if (!d.wms.urlBase) f.push('Informe o endereço do WMS.');
  if (d.modo === 'normal' && !wmsTestado) f.push('Para enviar ao WMS, teste a conexão com ele.');
  if (d.movimentos.ativo && !/^\d{4}-\d{2}-\d{2}$/.test(d.movimentos.dataCorte)) f.push('Informe a partir de qual data os documentos serão enviados.');
  return f;
}
