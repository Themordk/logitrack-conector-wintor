import { expect, test } from 'vitest';
import { faltaParaSalvar, normalizarHora, type DadosConfiguracao } from './configuracao';

const dados = (): DadosConfiguracao => ({
  oracle: { servidor: 's', porta: 1521, servico: 'x', usuario: 'u', senha: '', connectString: '', schema: 'WINTHOR', filial: '1', modoThick: false, libDir: '' },
  wms: { ambiente: 'producao', urlBase: 'https://x', chave: '', proxy: '' }, modo: 'simulacao', fuso: 'America/Sao_Paulo',
  movimentos: { ativo: false, dataCorte: '', intervaloPedidosSeg: 60, intervaloSituacaoSeg: 120, intervaloNfSeg: 120, intervaloNotaSaidaSeg: 120 }, cadastros: { intervaloMin: 15 }, expediente: { ativo: false, inicio: '06:00', fim: '20:00', intervaloForaMin: 15 }, conciliacao: { ativa: true, horario: '03:00', dias: 3, estoque: false },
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

test('horário de trabalho', () => {
  const d = dados();
  d.expediente = { ativo: true, inicio: '08:00', fim: '08:00', intervaloForaMin: 15 };
  expect(faltaParaSalvar(d, false, true)).toHaveLength(1);
  d.expediente.fim = '18:00';
  expect(faltaParaSalvar(d, false, true)).toHaveLength(0);
});

test('horário da conciliação', () => {
  expect(['3', '3:30', '0330', '03:00', '25:00', ''].map(normalizarHora)).toEqual(['03:00', '03:30', '03:30', '03:00', '25:00', '']);
  const d = dados();
  d.conciliacao.horario = '25:00';
  expect(faltaParaSalvar(d, false, true)).toHaveLength(1);
});
