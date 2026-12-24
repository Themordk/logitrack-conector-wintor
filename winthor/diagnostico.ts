/**
 * Diagnóstico: confere tudo o que o conector precisa antes de rodar.
 * Somente leitura (o teste de permissão de UPDATE usa WHERE 1 = 0 e desfaz).
 * Cada item volta OK, AVISO ou FALHA com uma explicação de como resolver.
 */
import { accessSync, constants, existsSync, mkdirSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigConector } from '../motor/config.js';
import { lerSegredos, metodoDoCofre, type Segredos } from '../motor/cofre.js';
import { CAMINHO_SAUDE, CAMINHO_TESTE_CHAVE } from '../motor/contrato.js';
import { HttpTransporte, VERSAO_CONECTOR, type Transporte } from '../motor/envio/transporte.js';
import { Fila } from '../motor/fila/fila.js';
import { situacaoFuso } from '../motor/fuso.js';
import { loggerSilencioso } from '../motor/log.js';
import { FonteOracle, type FonteDados } from './oracle/fonte.js';
import { VIEWS } from './oracle/views.js';

export type Situacao = 'OK' | 'AVISO' | 'FALHA';

export interface ItemDiagnostico {
  grupo: string;
  item: string;
  situacao: Situacao;
  detalhe: string;
  ms?: number;
}

export interface DependenciasDiagnostico {
  lerSegredos?: (arquivo: string) => Segredos;
  abrirOracle?: (cfg: ConfigConector['oracle'], senha: string) => Promise<FonteDados>;
  criarTransporte?: (cfg: ConfigConector, segredos: Segredos) => Transporte;
  versaoNode?: string;
  /** Fila já aberta (diagnóstico pedido ao serviço). */
  fila?: Fila;
}

const GB = 1024 ** 3;

export async function executarDiagnostico(cfg: ConfigConector, dep: DependenciasDiagnostico = {}): Promise<ItemDiagnostico[]> {
  const itens: ItemDiagnostico[] = [];
  const add = (grupo: string, item: string, situacao: Situacao, detalhe: string, ms?: number) =>
    itens.push({ grupo, item, situacao, detalhe, ...(ms !== undefined ? { ms } : {}) });
  const cronometrar = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
    const t = Date.now();
    const r = await fn();
    return [r, Date.now() - t];
  };

  // ---------------------------------------------------------------- máquina
  const versaoNode = dep.versaoNode ?? process.versions.node;
  const [maior, menor] = versaoNode.split('.').map(Number);
  const nodeOk = (maior ?? 0) > 22 || ((maior ?? 0) === 22 && (menor ?? 0) >= 13);
  add('Máquina', 'Versão do Node.js', nodeOk ? 'OK' : 'FALHA', nodeOk ? `v${versaoNode}` : `v${versaoNode}: é preciso 22.13 ou mais novo (recomendado 24 LTS).`);
  add('Máquina', 'Versão do conector', 'OK', `${VERSAO_CONECTOR} · ambiente ${cfg.ambiente} · modo ${cfg.modo}`);

  try {
    mkdirSync(dirname(cfg.fila.arquivo), { recursive: true });
    const s = statfsSync(dirname(cfg.fila.arquivo));
    const livre = s.bavail * s.bsize;
    const txt = `${(livre / GB).toFixed(1)} GB livres`;
    add('Máquina', 'Espaço em disco', livre < 1 * GB ? 'FALHA' : livre < 10 * GB ? 'AVISO' : 'OK', livre < 10 * GB ? `${txt} (recomendado: 10 GB)` : txt);
  } catch (e) {
    add('Máquina', 'Espaço em disco', 'AVISO', `Não foi possível medir: ${(e as Error).message}`);
  }

  try {
    mkdirSync(cfg.log.pasta, { recursive: true });
    accessSync(cfg.log.pasta, constants.W_OK);
    add('Máquina', 'Pasta de logs', 'OK', cfg.log.pasta);
  } catch (e) {
    add('Máquina', 'Pasta de logs', 'FALHA', `Sem permissão de escrita em ${cfg.log.pasta}: ${(e as Error).message}`);
  }

  try {
    if (!dep.fila && !existsSync(cfg.fila.arquivo)) {
      add('Máquina', 'Fila local', 'OK', `Ainda não criada: nasce na primeira execução · ${cfg.fila.arquivo}`);
    } else {
      const fila = dep.fila ?? new Fila(cfg.fila.arquivo);
      try {
        const integ = fila.verificarIntegridade();
        const r = fila.resumo();
        const abertas = r.porEstado.filter((x) => !['ENVIADO', 'DESCARTADO'].includes(x.estado)).reduce((a, x) => a + x.total, 0);
        const quarentena = r.quarentenaPorMotivo.reduce((a, x) => a + x.total, 0);
        add('Máquina', 'Fila local', integ === 'ok' ? 'OK' : 'FALHA',
          integ === 'ok' ? `${abertas} pendentes · ${quarentena} em quarentena · ${cfg.fila.arquivo}` : `Arquivo corrompido (${integ}). Restaure o backup da fila.`);
      } finally {
        if (!dep.fila) fila.fechar();
      }
    }
  } catch (e) {
    add('Máquina', 'Fila local', 'FALHA', (e as Error).message);
  }

  const f = situacaoFuso(cfg.fuso);
  add('Máquina', 'Fuso horário', f.igual ? 'OK' : 'AVISO', f.igual
    ? `Filial em ${cfg.fuso}, igual ao deste computador.`
    : `Filial em ${cfg.fuso} e este computador em ${f.sistema}. As datas dos documentos usam o da filial; confira o fuso e o relógio do Windows.`);

  // ---------------------------------------------------------------- segredos
  let segredos: Segredos | null = null;
  try {
    segredos = (dep.lerSegredos ?? lerSegredos)(cfg.segredos.arquivo);
    const metodo = metodoDoCofre(cfg.segredos.arquivo);
    const descricao: Record<string, string> = {
      'dpapi-maquina': 'DPAPI do Windows',
      'aes-256-gcm-maquina': 'AES-256 com chave da identidade desta máquina',
      'aes-256-gcm': 'AES-256 com chave em arquivo separado',
    };
    add('Segredos', 'Senha do Oracle e API Key', metodo === 'aes-256-gcm' && process.platform === 'win32' ? 'AVISO' : 'OK',
      `Cifrados e legíveis nesta máquina (${descricao[metodo ?? ''] ?? 'método de teste'}).`);
  } catch (e) {
    add('Segredos', 'Senha do Oracle e API Key', 'FALHA', `${(e as Error).message}`);
  }

  // ---------------------------------------------------------------- Oracle
  if (cfg.oracle.usuario.toUpperCase() === 'SYSTEM' || cfg.oracle.usuario.toUpperCase() === 'SYS') {
    add('Oracle', 'Usuário do conector', 'AVISO',
      `O conector está usando ${cfg.oracle.usuario.toUpperCase()} (administrador do banco). Recomendado: usuário dedicado só com SELECT nas views WMS_CLT_* e UPDATE em PCPEDC.`);
  } else {
    add('Oracle', 'Usuário do conector', 'OK', cfg.oracle.usuario);
  }

  let clienteOk = true;
  if (cfg.oracle.modoThick) {
    const lib = cfg.oracle.libDir ?? '';
    const arquivoCliente = process.platform === 'win32' ? 'oci.dll' : 'libclntsh.so';
    if (!existsSync(lib)) {
      clienteOk = false;
      add('Oracle', 'Oracle Instant Client (modo Thick)', 'FALHA', `Pasta "${lib}" não existe. Descompacte o Instant Client nela ou corrija "oracle.libDir".`);
    } else if (!existsSync(join(lib, arquivoCliente))) {
      clienteOk = false;
      add('Oracle', 'Oracle Instant Client (modo Thick)', 'FALHA', `"${arquivoCliente}" não encontrado em "${lib}". Aponte "oracle.libDir" para a pasta que contém o ${arquivoCliente} (ex.: C:\\oracle\\instantclient_19_32).`);
    } else {
      add('Oracle', 'Oracle Instant Client (modo Thick)', 'OK', lib);
    }
  }

  if (segredos && clienteOk) {
    let fonte: FonteDados | null = null;
    try {
      const abrir = dep.abrirOracle ?? ((c, s) => FonteOracle.abrir(c, s, loggerSilencioso));
      const [f, ms] = await cronometrar(() => abrir(cfg.oracle, segredos!.oracleSenha));
      fonte = f;
      add('Oracle', 'Conexão', 'OK', `${cfg.oracle.connectString} · Oracle ${f.versaoServidor()} · driver ${f.descricaoDriver?.() ?? (cfg.oracle.modoThick ? 'Thick' : 'Thin')}`, ms);
    } catch (e) {
      add('Oracle', 'Conexão', 'FALHA', explicarErroOracle((e as Error).message));
    }

    if (fonte) {
      try {
        const colunas = await fonte.consultar<{ TABLE_NAME: string; COLUMN_NAME: string }>(
          `SELECT table_name, column_name FROM all_tab_columns WHERE owner = :owner AND table_name LIKE 'WMS\\_CLT\\_%' ESCAPE '\\'`,
          { owner: cfg.oracle.schema },
        );
        const porView = new Map<string, Set<string>>();
        for (const c of colunas) {
          if (!porView.has(c.TABLE_NAME)) porView.set(c.TABLE_NAME, new Set());
          porView.get(c.TABLE_NAME)!.add(c.COLUMN_NAME);
        }
        for (const v of VIEWS) {
          const existentes = porView.get(v.nome);
          if (!existentes) {
            add('Views', v.nome, 'FALHA', `View não encontrada em ${cfg.oracle.schema}. Aplique o script 02_views_wms_clt.sql.`);
            continue;
          }
          const faltando = v.colunas.filter((c) => !existentes.has(c));
          if (faltando.length) {
            add('Views', v.nome, 'FALHA', `Colunas ausentes: ${faltando.join(', ')}. A view foi alterada; reaplique o script 02.`);
            continue;
          }
          try {
            const [, ms] = await cronometrar(() => fonte!.consultar(`SELECT * FROM ${cfg.oracle.schema}.${v.nome} WHERE ${v.teste}`, {}, 1));
            add('Views', v.nome, ms > 10_000 ? 'AVISO' : 'OK', ms > 10_000 ? `Respondeu, mas devagar (${ms} ms). Verifique o plano de execução com o DBA.` : 'Responde', ms);
          } catch (e) {
            add('Views', v.nome, 'FALHA', explicarErroOracle((e as Error).message));
          }
        }
      } catch (e) {
        add('Views', 'Leitura do dicionário', 'FALHA', explicarErroOracle((e as Error).message));
      }

      try {
        await fonte.testarPermissaoMarcacao();
        add('Oracle', 'Permissão para marcar pedido (PCPEDC)', 'OK', 'Travar o pedido, ler os itens e gravar LOCALIZACAOPEDIDO/DTWMS: permitido (testado sem alterar nem travar dados).');
      } catch (e) {
        add('Oracle', 'Permissão para marcar pedido (PCPEDC)', 'FALHA', `${explicarErroOracle((e as Error).message)} O usuário precisa de SELECT e UPDATE (LOCALIZACAOPEDIDO, DTWMS) em ${cfg.oracle.schema}.PCPEDC.`);
      }
      await fonte.fechar().catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- Movimentos (E4)
  {
    const m = cfg.movimentos;
    if (!m.ativo) {
      add('Movimentos', 'Pedidos, requisições e NF de entrada', 'OK', 'Desligados ("movimentos.ativo": false): só cadastros são enviados.');
    } else {
      const partes = [m.pedidos ? 'pedidos' : null, m.requisicoes ? 'requisições' : null, m.nfEntrada ? 'NF de entrada' : null].filter(Boolean).join(', ');
      add('Movimentos', 'Pedidos, requisições e NF de entrada', 'OK', `Ligados desde ${m.dataCorte}: ${partes}.`);
      add('Movimentos', 'Marcação do pedido no Winthor', m.marcarPedidos ? 'OK' : 'AVISO', m.marcarPedidos
        ? (cfg.modo === 'simulacao' ? 'Modo simulação: nenhum pedido é marcado.' : 'Só depois de conferir o pedido no WMS e no Winthor.')
        : 'Desligada ("movimentos.marcarPedidos": false): pedidos aceitos pelo WMS continuam sem LOCALIZACAOPEDIDO.');
    }
  }

  // ---------------------------------------------------------------- LogiTrack
  const transporte = dep.criarTransporte
    ? dep.criarTransporte(cfg, segredos ?? { oracleSenha: '-', apiKey: '-' })
    : new HttpTransporte(cfg.api.urlBase, segredos?.apiKey ?? '', 15_000, cfg.api.proxy);
  try {
    if (cfg.api.proxy) add('LogiTrack', 'Proxy', 'OK', `Usando proxy ${cfg.api.proxy.replace(/\/\/[^@]*@/, '//***@')}`);
    try {
      const r = await transporte.enviar({ metodo: 'GET', caminho: CAMINHO_SAUDE, semChave: true, timeoutMs: 15_000 });
      if (r.status === 200) {
        add('LogiTrack', 'API no ar (/health)', 'OK', cfg.api.urlBase, r.duracaoMs);
        const dataServidor = Date.parse(r.cabecalhos['date'] ?? '');
        if (Number.isFinite(dataServidor)) {
          const diff = Math.abs(Date.now() - dataServidor);
          add('Máquina', 'Relógio', diff > 120_000 ? 'AVISO' : 'OK',
            diff > 120_000 ? `Relógio desta máquina difere ${Math.round(diff / 1000)} s do servidor. Ative a sincronização de horário (NTP).` : `Diferença de ${Math.round(diff / 1000)} s`);
        }
      } else {
        add('LogiTrack', 'API no ar (/health)', 'FALHA', `HTTP ${r.status}: ${r.texto.slice(0, 200)}`, r.duracaoMs);
      }
    } catch (e) {
      add('LogiTrack', 'API no ar (/health)', 'FALHA',
        `Sem resposta de ${cfg.api.urlBase}: ${(e as Error).message}. Verifique a saída para a internet (porta 443) e se há proxy.`);
    }

    if (segredos) {
      try {
        const r = await transporte.enviar({ metodo: 'GET', caminho: CAMINHO_TESTE_CHAVE, timeoutMs: 15_000 });
        if (r.status === 200) add('LogiTrack', 'API Key', 'OK', 'Aceita pelo LogiTrack.', r.duracaoMs);
        else if (r.status === 401) add('LogiTrack', 'API Key', 'FALHA', 'Recusada (401). Confira a chave com o suporte LogiTrack e rode "conector configurar".');
        else add('LogiTrack', 'API Key', 'AVISO', `Resposta inesperada: HTTP ${r.status}.`);
      } catch (e) {
        add('LogiTrack', 'API Key', 'FALHA', `Não foi possível testar: ${(e as Error).message}`);
      }
    }
  } finally {
    await transporte.fechar().catch(() => undefined);
  }

  const ordem = ['Máquina', 'Segredos', 'Oracle', 'Views', 'LogiTrack'];
  return itens
    .map((i, n) => ({ i, n }))
    .sort((a, b) => ordem.indexOf(a.i.grupo) - ordem.indexOf(b.i.grupo) || a.n - b.n)
    .map((x) => x.i);
}

/** Traduz os erros Oracle mais comuns para uma ação. */
export function explicarErroOracle(msg: string): string {
  const dicas: [RegExp, string][] = [
    [/ORA-01017/, 'Usuário ou senha do Oracle incorretos.'],
    [/ORA-12541|ECONNREFUSED|NJS-503/, 'Servidor Oracle não respondeu na porta informada (listener desligado ou firewall).'],
    [/ORA-12514|NJS-518/, 'Nome do serviço (connectString) não existe neste servidor Oracle.'],
    [/ORA-00942/, 'Tabela ou view não existe, ou o usuário não tem permissão de leitura.'],
    [/ORA-01031/, 'O usuário não tem a permissão necessária.'],
    [/ORA-00904/, 'Coluna inexistente na view (a view foi alterada).'],
    [/NJS-116/, 'O banco autentica pelo formato antigo de senha do Oracle 10g (parâmetro sec_case_sensitive_logon = FALSE, comum em bancos do Winthor), que o modo Thin do driver não aceita. Solução: modo Thick — instale o Oracle Instant Client 19 e configure "oracle.modoThick": true e "oracle.libDir". Não altere o parâmetro do banco sem validar com o Winthor.'],
    [/DPI-1047/, 'Oracle Instant Client não carregou. Confira se "oracle.libDir" aponta para a pasta com o oci.dll e se o Microsoft Visual C++ Redistributable (x64, 2015-2022) está instalado.'],
    [/DPI-1072/, 'Versão do Oracle Instant Client não suportada. Use o Instant Client 19 ou mais novo.'],
    [/NJS-077|NJS-090|initOracleClient/i, 'O modo Thick precisa ser ativado antes da primeira conexão e só uma vez por processo; reinicie o conector.'],
    [/NJS-138|NJS-533/, 'Este banco exige o modo Thick do driver. Configure "oracle.modoThick" e "oracle.libDir" (Instant Client).'],
    [/ENOTFOUND|EAI_AGAIN/, 'Nome do servidor Oracle não encontrado (DNS).'],
    [/DPI-1080|NJS-123|ORA-03156|timeout/i, 'O banco demorou demais para responder.'],
  ];
  const dica = dicas.find(([re]) => re.test(msg))?.[1];
  return dica ? `${dica} (${msg.split('\n')[0]})` : msg.split('\n')[0] ?? msg;
}

export function formatarDiagnostico(itens: ItemDiagnostico[]): string {
  const icone: Record<Situacao, string> = { OK: '[ OK  ]', AVISO: '[AVISO]', FALHA: '[FALHA]' };
  const linhas: string[] = [];
  let grupo = '';
  for (const i of itens) {
    if (i.grupo !== grupo) {
      grupo = i.grupo;
      linhas.push('', grupo);
    }
    linhas.push(`  ${icone[i.situacao]} ${i.item}${i.ms !== undefined ? ` (${i.ms} ms)` : ''}`);
    linhas.push(`          ${i.detalhe}`);
  }
  const falhas = itens.filter((i) => i.situacao === 'FALHA').length;
  const avisos = itens.filter((i) => i.situacao === 'AVISO').length;
  linhas.push('', falhas ? `Resultado: ${falhas} falha(s), ${avisos} aviso(s). Corrija as falhas antes de iniciar o serviço.` : `Resultado: pronto para rodar (${avisos} aviso(s)).`);
  return linhas.join('\n');
}
