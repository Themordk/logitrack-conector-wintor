import { quando, quantidade } from './formato';
import { describe, expect, it } from 'vitest';
import { ambiente, duracao, horaOuData, intervalo, nomeRegistro, situacaoRotina } from './formato';
import type { Rotina } from './tipos';

const rotina: Rotina = { nome: 'pedidos', titulo: 'Pedidos', intervaloMs: 60_000, horario: null, pausada: false, rodando: false, ultimaEm: 1, ultimaDuracaoMs: 10, ultimaOkEm: 1, erro: null };

describe('formato', () => {
  it('tempos', () => {
    expect(intervalo(60_000)).toBe('60 s');
    expect(intervalo(120_000)).toBe('2 min');
    expect(intervalo(900_000)).toBe('15 min');
    expect(intervalo(7_200_000)).toBe('2 h');
    expect(duracao(300)).toBe('menos de 1 s');
    expect(horaOuData(null)).toBe('—');
    expect(horaOuData(new Date(2027, 1, 9, 8, 5).getTime(), new Date(2027, 1, 10))).toBe('09/02 08:05');
  });
  it('situação da rotina: o que impede vem primeiro', () => {
    expect(situacaoRotina(rotina, true).rotulo).toBe('Em dia');
    expect(situacaoRotina(rotina, false).rotulo).toBe('Esperando o banco');
    expect(situacaoRotina({ ...rotina, erro: 'x' }, true).rotulo).toBe('Com erro');
    expect(situacaoRotina({ ...rotina, erro: 'x', pausada: true }, true).rotulo).toBe('Pausada');
  });
  it('ambiente: simulação ganha de produção', () => {
    expect(ambiente({ ambiente: 'producao', modo: 'simulacao' })?.rotulo).toBe('Simulação');
    expect(ambiente({ ambiente: 'producao', modo: 'normal' })?.rotulo).toBe('Produção');
    expect(ambiente({ ambiente: null, modo: null })).toBeNull();
  });
  it('nome do registro', () => {
    expect(nomeRegistro('WTH-PED-123')).toBe('Pedido 123');
    expect(nomeRegistro('WTH-NFE-9001', '5521-1')).toBe('Nota 5521-1');
    expect(nomeRegistro('WTH-NFE-9001')).toBe('Nota da transação 9001');
    expect(nomeRegistro('OUTRO')).toBe('OUTRO');
  });
});

it('rotina diária e quantidades', () => {
  expect(quando({ horario: '03:00', intervaloMs: 86_400_000 })).toBe('todo dia às 03:00');
  expect(quando({ horario: null, intervaloMs: 900_000 })).toBe('a cada 15 min');
  expect(duracao(212_000)).toBe('4 min');
  expect(nomeRegistro('WTH-NFS-77', '900-1')).toBe('Nota de saída 900-1');
  expect(nomeRegistro('WTH-NFE-77')).toBe('Nota da transação 77');
  expect(quantidade(38.42 - 35.9)).toBe('2,52');
  expect(quantidade(-0.0000001)).toBe('0');
  expect(situacaoRotina({ ...rotina, horario: '03:00', ultimaOkEm: null }, true).rotulo).toBe('Programada');
});
