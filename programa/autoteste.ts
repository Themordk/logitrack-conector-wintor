/**
 * Confere se o programa funciona NESTE computador, sem configuração, Oracle nem internet:
 * banco da fila, cifra, trava, fuso e driver do Oracle. O GitHub roda isto no .exe de cada
 * versão; o suporte pode rodar no cliente.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import oracledb from 'oracledb';
import { criarCifra } from '../motor/cifra.js';
import { chaveDaFila, metodoDoCofre } from '../motor/cofre.js';
import { conferirArquivo, copiarFila, filaCifrada } from '../motor/copia.js';
import { Fila } from '../motor/fila/fila.js';
import { aplicarFuso, situacaoFuso } from '../motor/fuso.js';
import { adquirirTrava, ErroTrava } from '../motor/trava.js';
import { SCRIPTS_SQL, lerScript } from '../winthor/sql.js';

export interface ItemAutoteste {
  item: string;
  ok: boolean;
  detalhe: string;
}

export function autoteste(): ItemAutoteste[] {
  const pasta = mkdtempSync(join(tmpdir(), 'conector-autoteste-'));
  const r: ItemAutoteste[] = [];
  const provar = (item: string, fn: () => string) => {
    try {
      r.push({ item, ok: true, detalhe: fn() });
    } catch (e) {
      r.push({ item, ok: false, detalhe: (e as Error).message });
    }
  };
  const exigir = (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); };
  try {
    const arquivo = join(pasta, 'dados', 'fila.db');
    const arquivoChave = join(pasta, 'config', 'fila.chave.dat');
    provar('Cofre deste computador', () => {
      const a = chaveDaFila(arquivoChave, false);
      exigir(a.equals(chaveDaFila(arquivoChave, true)), 'a chave gravada não é a mesma lida de volta');
      return `método ${metodoDoCofre(arquivoChave)}`;
    });
    provar('Fila cifrada em disco e cópia', () => {
      const cifra = criarCifra(chaveDaFila(arquivoChave, false));
      let fila = new Fila(arquivo, { cifra });
      fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1', descricao: 'ação' } });
      const copia = copiarFila(fila, arquivo, join(pasta, 'copias'), 2);
      fila.fechar();
      exigir(filaCifrada(arquivo), 'o conteúdo ficou em texto aberto');
      exigir(conferirArquivo(copia) === 'ok', 'a cópia não passou na conferência');
      fila = new Fila(arquivo, { cifra });
      const m = fila.ultimaMensagem('grupo', 'G1');
      fila.fechar();
      exigir(m && JSON.parse(m.payload ?? '').descricao === 'ação', 'o conteúdo não voltou igual');
      return `SQLite ${process.versions.sqlite ?? ''}`.trim();
    });
    provar('Trava de um processo só', () => {
      const liberar = adquirirTrava(arquivo);
      try {
        adquirirTrava(arquivo)();
      } catch (e) {
        exigir(e instanceof ErroTrava, (e as Error).message);
        return 'a segunda abertura foi recusada';
      } finally {
        liberar();
      }
      throw new Error('duas aberturas ao mesmo tempo foram aceitas');
    });
    provar('Fuso da filial', () => {
      const antes = process.env.TZ;
      try {
        aplicarFuso('America/Manaus');
        exigir(new Date(2027, 1, 10).toISOString() === '2027-02-10T04:00:00.000Z', 'o fuso escolhido não valeu');
        aplicarFuso('America/Sao_Paulo');
        exigir(new Date(2027, 1, 10).toISOString() === '2027-02-10T03:00:00.000Z', 'o fuso escolhido não valeu');
      } finally {
        if (antes === undefined) delete process.env.TZ;
        else process.env.TZ = antes;
      }
      return `Windows em ${situacaoFuso('America/Sao_Paulo').sistema}`;
    });
    provar('Driver do Oracle, modo direto', () => {
      exigir(oracledb.thin, 'o driver não abriu em modo direto');
      return `node-oracledb ${oracledb.versionString}`;
    });
    provar('Driver do Oracle, modo Instant Client', () => {
      // Sem o Instant Client instalado, o esperado é o driver carregar e reclamar da pasta.
      try {
        oracledb.initOracleClient({ libDir: join(pasta, 'sem-instant-client') });
      } catch (e) {
        const msg = (e as Error).message.split('\n')[0]!;
        exigir(/DPI-1047/.test(msg), msg);
        return 'módulo carregado (Instant Client não testado)';
      }
      return 'Instant Client encontrado neste computador';
    });
    provar('Scripts do banco', () => {
      for (const s of SCRIPTS_SQL) lerScript(s);
      return `${SCRIPTS_SQL.length} scripts`;
    });
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
  return r;
}
