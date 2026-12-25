import { expect, test } from 'vitest';
import { faltaParaSalvar, type DadosConfiguracao } from './configuracao';

const dados = (): DadosConfiguracao => ({
  oracle: { servidor: 's', porta: 1521, servico: 'x', usuario: 'u', senha: '', connectString: '', schema: 'WINTHOR', filial: '1', modoThick: false, libDir: '' },
  wms: { ambiente: 'producao', urlBase: 'https://x', chave: '', proxy: '' }, modo: 'simulacao', fuso: 'America/Sao_Paulo',
  movimentos: { ativo: false, dataCorte: '', intervaloPedidosSeg: 60, intervaloSituacaoSeg: 120, intervaloNfSeg: 120 }, cadastros: { intervaloMin: 15 },
});

test('simulação salva sem o WMS; enviar de verdade exige o teste dele', () => {
  expect(faltaParaSalvar(dados(), false, true)).toEqual([]);
  expect(faltaParaSalvar({ ...dados(), modo: 'normal' }, false, true)).toHaveLength(1);
  expect(faltaParaSalvar({ ...dados(), modo: 'normal' }, true, true)).toEqual([]);
});

test('banco testado, filial e data inicial são obrigatórios', () => {
  const d = dados();
  d.oracle.filial = '';
  d.movimentos.ativo = true;
  expect(faltaParaSalvar(d, false, false)).toHaveLength(3);
});
