/**
 * Desempenho da fila com volume de carga inicial, gravando em disco de verdade
 * (é no disco que o custo de um commit por item aparecia, sobretudo no Windows).
 * Limites folgados: o objetivo é pegar regressão de ordem de grandeza, não medir a máquina.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fila } from '../motor/fila/fila.js';
import { Despachante } from '../motor/envio/despachante.js';
import { SimulacaoTransporte } from '../motor/envio/transporte.js';
import type { Logger } from '../motor/log.js';

const silencioso = new Proxy({}, { get: (_t, p) => (p === 'filho' ? () => silencioso : () => undefined) }) as unknown as Logger;

test('carga de 10 mil produtos e 500 parceiros em disco: commit por lote e reserva sem varrer o histórico', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'desempenho-'));
  const fila = new Fila(join(pasta, 'fila.db'));
  try {
    const t0 = Date.now();
    fila.emTransacao(() => {
      for (let i = 0; i < 20; i++) fila.enfileirar({ entidade: 'grupo', codigoErp: `G${i}`, payload: { codigo_erp: `G${i}`, descricao: 'g' } });
      // Produtos antes dos parceiros: o pior caso para as dependências.
      for (let i = 0; i < 10_000; i++) {
        fila.enfileirar({ entidade: 'produto', codigoErp: `X${i}`, payload: {
          codigo_erp: `X${i}`, descricao: `produto ${i}`, parceiro_codigo_erp: `P${i % 500}`, grupo_codigo_erp: `G${i % 20}`,
          embalagens: [{ ean: String(7890000000000 + i), fator: 1, embalagem: 'UN' }] } });
      }
      for (let i = 0; i < 500; i++) fila.enfileirar({ entidade: 'parceiro', codigoErp: `P${i}`, payload: { codigo_erp: `P${i}`, razao_social: 'p' } });
    });
    const tEnfileirar = Date.now() - t0;

    const desp = new Despachante({ fila, transporte: new SimulacaoTransporte(join(pasta, 'sim')), log: silencioso, concorrencia: 2 });
    const t1 = Date.now();
    await desp.processarAteOcioso(5 * 60_000);
    const tEnvio = Date.now() - t1;

    const enviados = fila.resumo().porEstado.filter((x) => x.estado === 'ENVIADO').reduce((s, x) => s + Number(x.total), 0);
    assert.equal(enviados, 10_520);
    // Referência: ~0,3 s e ~1 s numa máquina comum; antes da correção, ~10x mais.
    assert.ok(tEnfileirar < 15_000, `enfileirar levou ${tEnfileirar} ms`);
    assert.ok(tEnvio < 30_000, `envio levou ${tEnvio} ms`);
  } finally {
    fila.fechar();
    rmSync(pasta, { recursive: true, force: true });
  }
});
