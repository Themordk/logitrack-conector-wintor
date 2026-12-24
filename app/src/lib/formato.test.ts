import { describe, expect, it } from 'vitest';
import { ambiente, duracao, horaOuData, intervalo, juntarPendencias, nomeDocumento, situacaoRotina } from './formato';
import type { Rotina } from './tipos';

const rotina: Rotina = { nome: 'pedidos', titulo: 'Pedidos', intervaloMs: 60_000, pausada: false, rodando: false, ultimaEm: 1, ultimaDuracaoMs: 10, ultimaOkEm: 1, erro: null };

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
  it('nome do documento e lista única de pendências', () => {
    expect(nomeDocumento('WTH-PED-123')).toBe('Pedido 123');
    expect(nomeDocumento('OUTRO')).toBe('OUTRO');
    const l = juntarPendencias(
      [{ entidade: 'documento_saida', chave: 'WTH-PED-2', codigo: 'X', mensagem: 'm', criado_em: 20 }],
      [{ id: 1, entidade: 'produto', chave: 'WTH-PROD-9', erro_codigo: 'C', erro_mensagem: null, responsavel: 'cadastro_cliente', atualizado_em: 10 }],
    );
    expect(l.map((x) => x.documento)).toEqual(['Produto 9', 'Pedido 2']);
    expect(l[0]!.quem).toBe('Cadastro no Winthor');
  });
});
