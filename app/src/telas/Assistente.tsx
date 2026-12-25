import { useEffect, useId, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { AvisoDados } from '@/components/Aviso';
import { Cabecalho, Rodape } from '@/components/Cabecalho';
import { Quadro } from '@/components/Quadro';
import { SectionCard, StatusPill, type Tone } from '@/components/ds';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { conector } from '@/lib/conector';
import { duracao, lenta } from '@/lib/formato';
import { faltaParaSalvar, normalizarHora, FUSOS, PADRAO, type DadosConfiguracao, type RespostaConfiguracao, type ResultadoOracle, type ResultadoViews, type ResultadoWms, type SituacaoView } from '@/lib/configuracao';
import type { StatusGeral } from '@/lib/tipos';
import { cn } from '@/lib/utils';

type Passo = 'banco' | 'views' | 'wms' | 'envio' | 'salvar';
const PASSOS: [Passo, string][] = [['banco', 'Banco de dados'], ['views', 'Views do Winthor'], ['wms', 'WMS'], ['envio', 'O que enviar'], ['salvar', 'Conferir e salvar']];

const campo = 'h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

/**
 * Primeiro uso e botão "Configurações": credenciais do banco, conferência das views campo a
 * campo, WMS, o que enviar e salvar. Só o último passo grava, com permissão de administrador.
 */
export function Assistente({ status, avisar, aoFechar, aoSalvar }: {
  status: StatusGeral; avisar: (a: AvisoDados) => void; aoFechar?: () => void; aoSalvar: () => void;
}) {
  const [inicial, setInicial] = useState<RespostaConfiguracao | null>(null);
  const [erroInicial, setErroInicial] = useState<string | null>(null);
  const [d, setD] = useState<DadosConfiguracao | null>(null);
  const [passo, setPasso] = useState<Passo>('banco');
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [banco, setBanco] = useState<ResultadoOracle | null>(null);
  const [views, setViews] = useState<{ r: ResultadoViews; relatorio: string } | null>(null);
  const [erroViews, setErroViews] = useState<string | null>(null);
  const [wms, setWms] = useState<ResultadoWms | null>(null);
  const [erroSalvar, setErroSalvar] = useState<string | null>(null);
  const conteudo = useRef<HTMLDivElement>(null);
  const conferenciaAtual = useRef(0);

  function carregar() {
    setErroInicial(null);
    conector.lerConfiguracao()
      .then((r) => { if (r.ok) { setInicial(r); setD(r.dados); } else setErroInicial(r.mensagem ?? 'O serviço não respondeu.'); })
      .catch((e: unknown) => setErroInicial(String(e)));
  }
  useEffect(carregar, []);
  useEffect(() => { conteudo.current?.scrollTo(0, 0); }, [passo]);

  if (!d || !inicial) {
    return (
      <div className="flex h-full flex-col">
        <Cabecalho status={status} />
        <main className="flex-1 px-6 py-6">
          {erroInicial ? (
            <Quadro tom="danger" titulo="Não foi possível abrir a configuração" texto={erroInicial}>
              <Button size="sm" variant="outline" onClick={carregar}>Tentar de novo</Button>
            </Quadro>
          ) : <div className="h-64 max-w-3xl rounded-lg bg-muted" aria-busy="true" aria-label="Carregando" />}
        </main>
        <Rodape status={status}>{aoFechar && <Button size="sm" variant="outline" onClick={aoFechar}>Voltar</Button>}</Rodape>
      </div>
    );
  }
  const dados = d;
  const ini = inicial;

  // Mudou a credencial, o teste anterior não vale mais.
  const mudarBanco = (v: Partial<DadosConfiguracao['oracle']>) => { setD({ ...dados, oracle: { ...dados.oracle, connectString: '', ...v } }); setBanco(null); setViews(null); };
  const mudarOrigem = (v: Partial<DadosConfiguracao['oracle']>) => setD({ ...dados, oracle: { ...dados.oracle, ...v } });
  const mudarWms = (v: Partial<DadosConfiguracao['wms']>) => { setD({ ...dados, wms: { ...dados.wms, ...v } }); setWms(null); };
  const mudarMov = (v: Partial<DadosConfiguracao['movimentos']>) => setD({ ...dados, movimentos: { ...dados.movimentos, ...v } });

  const mudarCon = (v: Partial<DadosConfiguracao['conciliacao']>) => setD({ ...dados, conciliacao: { ...dados.conciliacao, ...v } });

  const mudarExp = (v: Partial<DadosConfiguracao['expediente']>) => setD({ ...dados, expediente: { ...dados.expediente, ...v } });
  const demorou = (nome: string) => status.conector?.rotinas?.find((r) => r.nome === nome)?.ultimaDuracaoMs ?? null;

  async function rodar(nome: string, fn: () => Promise<void>) {
    setOcupado(nome);
    try { await fn(); } catch (e) { avisar({ tom: 'danger', texto: `Não foi possível falar com o serviço. ${String(e)}` }); } finally { setOcupado(null); }
  }

  const testarBanco = () => rodar('banco', async () => {
    let r = await conector.testarOracle(dados.oracle);
    if (r.codigo === 'PASTA_NAO_LIBERADA') {
      const l = await conector.liberarInstantClient(dados.oracle.libDir);
      if (!l.ok) { setBanco({ conectado: false, codigo: 'INSTANT_CLIENT', mensagem: l.mensagem ?? 'A pasta não foi liberada.' }); return; }
      r = await conector.testarOracle(dados.oracle);
    }
    const res = r.resultado ?? { conectado: false, mensagem: r.mensagem ?? 'O serviço não respondeu.' };
    setBanco(res);
    setViews(null);
    if (!res.conectado) return;
    const esquemas = res.esquemas ?? [];
    const conhecido = esquemas.find((e) => e.nome === dados.oracle.schema.toUpperCase());
    const melhor = conhecido ?? esquemas.find((e) => e.temViews) ?? esquemas[0];
    const oracle = { ...dados.oracle, connectString: res.connectString ?? '', schema: melhor?.nome ?? dados.oracle.schema };
    setD({ ...dados, oracle });
  });

  async function conferir(oracle = dados.oracle) {
    const vez = ++conferenciaAtual.current;
    await rodar('views', async () => {
      setErroViews(null);
      const r = await conector.conferirViews(oracle);
      if (vez !== conferenciaAtual.current) return;
      if (!r.resultado) { setViews(null); setErroViews(r.mensagem ?? 'O serviço não respondeu.'); return; }
      setViews({ r: r.resultado, relatorio: String(r.relatorio ?? '') });
      const daView = r.resultado.filialDasViews;
      if (daView && !oracle.filial) setD((x) => x && { ...x, oracle: { ...x.oracle, filial: daView } });
    });
  }

  const irPara = (p: Passo) => {
    setPasso(p);
    if (p === 'views' && !views && dados.oracle.schema) void conferir();
  };

  const testarWms = () => rodar('wms', async () => {
    const r = await conector.testarWms(dados.wms);
    setWms(r.resultado ?? { conectado: false, mensagem: r.mensagem ?? 'O serviço não respondeu.' });
  });

  const materialTi = () => rodar('ti', async () => {
    const r = await conector.salvarMaterialTi(views?.relatorio ?? null, dados.oracle.schema, dados.oracle.filial);
    avisar(r.ok
      ? { tom: 'success', texto: `Arquivos salvos em ${r.pasta}.${r.aviso ? ` Os scripts ficaram de fora: ${r.aviso}` : ''}` }
      : { tom: 'danger', texto: r.mensagem ?? 'Não foi possível salvar os arquivos.' });
  });

  const salvar = () => rodar('salvar', async () => {
    setErroSalvar(null);
    const r = await conector.salvarConfiguracao(dados);
    if (r.ok) { avisar({ tom: 'success', texto: 'Configuração salva. O conector está iniciando com ela.' }); aoSalvar(); }
    else setErroSalvar(r.mensagem ?? 'Não foi possível salvar.');
  });

  const mesmoBanco = ini.temSenha && ['servidor', 'porta', 'servico', 'modoThick', 'libDir'].every((k) => dados.oracle[k as 'servidor'] === ini.dados.oracle[k as 'servidor'])
    && dados.oracle.usuario.toUpperCase() === ini.dados.oracle.usuario.toUpperCase();
  const mesmoWms = ini.temChave && dados.wms.urlBase === ini.dados.wms.urlBase && dados.wms.proxy === ini.dados.wms.proxy;
  const viewsRuins = views?.r.views.filter((v) => v.situacao !== 'ok') ?? [];
  const filialTrocada = !!views?.r.filialDasViews && !!dados.oracle.filial && views.r.filialDasViews !== dados.oracle.filial;

  const situacao: Record<Passo, { tom: Tone; rotulo: string } | null> = {
    banco: banco ? (banco.conectado ? { tom: 'success', rotulo: 'Conectado' } : { tom: 'danger', rotulo: 'Sem conexão' }) : null,
    views: views ? (viewsRuins.length || filialTrocada || !views.r.podeMarcar ? { tom: 'warning', rotulo: 'Precisa de ajuste' } : { tom: 'success', rotulo: 'Completas' }) : erroViews ? { tom: 'danger', rotulo: 'Não conferidas' } : null,
    wms: wms ? (wms.conectado ? { tom: 'success', rotulo: 'Conectado' } : { tom: 'danger', rotulo: 'Sem conexão' }) : null,
    envio: null,
    salvar: null,
  };

  // Só o banco é obrigatório para seguir. Com a credencial já salva, dá para mudar o resto mesmo com o banco fora do ar.
  const podeAvancar = banco ? banco.conectado : mesmoBanco && !dados.oracle.senha;
  const indice = PASSOS.findIndex(([p]) => p === passo);
  const falta = faltaParaSalvar(dados, wms ? wms.conectado : mesmoWms && !dados.wms.chave, podeAvancar);

  return (
    <div className="flex h-full flex-col">
      <Cabecalho status={status} />
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Etapas da configuração" className="w-56 shrink-0 border-r border-border px-3 py-6">
          <ol className="space-y-1">
            {PASSOS.map(([p, titulo], i) => (
              <li key={p}>
                <button
                  type="button" aria-current={p === passo ? 'step' : undefined} disabled={ocupado !== null || (i > 0 && !podeAvancar)} onClick={() => irPara(p)}
                  className={cn('w-full rounded-md px-3 py-2 text-left text-body transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed',
                    p === passo ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground enabled:hover:bg-muted/50')}
                >
                  <span className="tabular-nums">{i + 1}.</span> {titulo}
                  {situacao[p] && <span className="mt-1 block"><StatusPill tone={situacao[p]!.tom}>{situacao[p]!.rotulo}</StatusPill></span>}
                </button>
              </li>
            ))}
          </ol>
        </nav>

        <main ref={conteudo} className="flex-1 overflow-auto px-6 py-6">
          <div className="max-w-3xl space-y-4">
            {passo === 'banco' && (
              <>
                {status.conector?.mensagem && (status.conector.fase === 'erro' || (status.conector.fase === 'aguardando_configuracao' && ini.existe)) && <Quadro tom="danger" titulo="O conector não conseguiu iniciar" texto={status.conector.mensagem} />}
                <SectionCard title="Acesso ao banco de dados do Winthor" description="Peça estes dados à TI da empresa ou ao consultor do Winthor.">
                  <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void testarBanco(); }}>
                    <div className="grid grid-cols-[1fr_7rem_12rem] gap-3">
                      <Campo rotulo="Servidor" ajuda="Nome ou IP do servidor do banco">
                        {(id) => <Input id={id} className="h-9" autoFocus value={dados.oracle.servidor} onChange={(e) => mudarBanco({ servidor: e.target.value.trim() })} spellCheck={false} />}
                      </Campo>
                      <Campo rotulo="Porta">
                        {(id) => <Input id={id} className="h-9 tabular-nums" inputMode="numeric" value={dados.oracle.porta || ''} onChange={(e) => mudarBanco({ porta: Number(e.target.value.replace(/\D/g, '')) })} />}
                      </Campo>
                      <Campo rotulo="Nome do serviço" ajuda="Ou o SID, em bancos antigos">
                        {(id) => <Input id={id} className="h-9" value={dados.oracle.servico} onChange={(e) => mudarBanco({ servico: e.target.value.trim() })} spellCheck={false} />}
                      </Campo>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <Campo rotulo="Usuário" ajuda="O script 04 cria o LOGITRACK_CONECTOR, só com as permissões necessárias">
                        {(id) => <Input id={id} className="h-9" autoComplete="off" value={dados.oracle.usuario} onChange={(e) => mudarBanco({ usuario: e.target.value.trim() })} spellCheck={false} />}
                      </Campo>
                      <Campo rotulo="Senha" ajuda={mesmoBanco ? 'Em branco, continua a que está salva' : 'Fica cifrada neste computador'}>
                        {(id) => <Input id={id} className="h-9" type="password" autoComplete="new-password" value={dados.oracle.senha} placeholder={mesmoBanco ? 'Senha salva' : ''} onChange={(e) => mudarBanco({ senha: e.target.value })} />}
                      </Campo>
                    </div>
                    {(dados.oracle.modoThick || banco?.codigo === 'SENHA_FORMATO_ANTIGO' || banco?.codigo === 'INSTANT_CLIENT') && (
                      <div className="space-y-3 rounded-md border border-border p-3">
                        <Checkbox checked={dados.oracle.modoThick} onChange={(v) => mudarBanco({ modoThick: v, libDir: v ? dados.oracle.libDir || ini.instantClient[0] || '' : dados.oracle.libDir })}>
                          Usar o Oracle Instant Client de 64 bits deste computador
                        </Checkbox>
                        {dados.oracle.modoThick && (
                          <Campo rotulo="Pasta do Instant Client" ajuda={ini.instantClient.length ? `Encontrado em ${ini.instantClient.join(' e ')}. No teste, o Windows pede permissão de administrador para usar a pasta.` : 'Nenhum de 64 bits foi encontrado. Baixe o "Basic Light" 19 para Windows x64 no site da Oracle e extraia, por exemplo, em C:\\oracle.'}>
                            {(id) => <Input id={id} className="h-9 font-mono" value={dados.oracle.libDir} onChange={(e) => mudarBanco({ libDir: e.target.value })} spellCheck={false} />}
                          </Campo>
                        )}
                      </div>
                    )}
                    <Button type="submit" size="sm" disabled={ocupado !== null}>
                      {ocupado === 'banco' && <Loader2 className="animate-spin" aria-hidden="true" />}
                      {ocupado === 'banco' ? 'Testando conexão' : 'Testar conexão'}
                    </Button>
                  </form>
                </SectionCard>
                {banco && !banco.conectado && <Quadro tom="danger" titulo="Não conectou ao banco" texto={banco.mensagem} />}
                {!banco?.conectado && !mesmoBanco && (
                  <SectionCard title="Ainda não tem o usuário e as views?" description="Salve os scripts, já preenchidos, e mande à TI ou ao consultor do Winthor.">
                    <div className="grid grid-cols-[1fr_8rem_auto] items-end gap-3">
                      <Campo rotulo="Esquema do Winthor">
                        {(id) => <Input id={id} className="h-9" value={dados.oracle.schema} onChange={(e) => mudarOrigem({ schema: e.target.value.trim().toUpperCase() })} spellCheck={false} />}
                      </Campo>
                      <Campo rotulo="Filial">
                        {(id) => <Input id={id} className="h-9 tabular-nums" inputMode="numeric" value={dados.oracle.filial} onChange={(e) => mudarOrigem({ filial: e.target.value.replace(/\D/g, '') })} />}
                      </Campo>
                      <Button size="sm" variant="outline" onClick={materialTi} disabled={ocupado !== null || !dados.oracle.schema || !dados.oracle.filial}>
                        {ocupado === 'ti' && <Loader2 className="animate-spin" aria-hidden="true" />}Salvar scripts
                      </Button>
                    </div>
                  </SectionCard>
                )}
                {banco?.conectado && (
                  <Quadro tom="success" titulo="Conectado ao banco" texto={`Oracle ${banco.versao ?? ''}. ${banco.esquemas?.length ? `Winthor encontrado em ${banco.esquemas.map((e) => e.nome).join(', ')}.` : 'Este usuário não enxerga as tabelas nem as views do Winthor.'}`}>
                    {banco.usuarioAdministrador && <p className="mt-2 text-body-sm text-warning">Este é um usuário administrador do banco. Serve para testar; em produção, use o usuário criado pelo script 04.</p>}
                  </Quadro>
                )}
              </>
            )}

            {passo === 'views' && (
              <>
                <SectionCard title="De onde ler no Winthor">
                  <div className="grid grid-cols-2 gap-3">
                    <Campo rotulo="Esquema" ajuda="Dono das tabelas do Winthor no banco">
                      {(id) => (banco?.esquemas?.length ?? 0) > 0 ? (
                        <select id={id} className={campo} value={dados.oracle.schema} disabled={ocupado !== null} onChange={(e) => { const oracle = { ...dados.oracle, schema: e.target.value }; mudarOrigem(oracle); setViews(null); void conferir(oracle); }}>
                          {!banco!.esquemas!.some((e) => e.nome === dados.oracle.schema) && <option value={dados.oracle.schema}>{dados.oracle.schema || 'Escolha'}</option>}
                          {banco!.esquemas!.map((e) => <option key={e.nome} value={e.nome}>{e.nome}{e.temViews ? '' : ' (sem as views)'}</option>)}
                        </select>
                      ) : <Input id={id} className="h-9" value={dados.oracle.schema} onChange={(e) => { mudarOrigem({ schema: e.target.value.trim().toUpperCase() }); setViews(null); }} spellCheck={false} />}
                    </Campo>
                    <CampoFilial dados={dados} banco={banco} mudar={(filial) => mudarOrigem({ filial })} daView={views?.r.filialDasViews ?? null} />
                  </div>
                </SectionCard>

                {filialTrocada && <Quadro tom="danger" titulo={`As views são da filial ${views!.r.filialDasViews}`} texto={`A filial escolhida é a ${dados.oracle.filial}. O conector só lê o que as views trazem: escolha a filial ${views!.r.filialDasViews} ou peça para recriar as views com os scripts da filial ${dados.oracle.filial}.`} />}
                {views && viewsRuins.length === 0 && views.r.versao.antiga && <Quadro tom="warning" titulo="Há uma versão mais nova das views" texto={`${views.r.versao.encontrada ? `As do banco são da versão ${views.r.versao.encontrada}` : 'As do banco não informam a versão'} e este conector pede a ${views.r.versao.esperada}. Peça à TI para aplicar os scripts 02 e 04 de novo.`} />}
                {erroViews && <Quadro tom="danger" titulo="Não foi possível conferir as views" texto={erroViews} />}

                <SectionCard
                  flush title="Views que o conector precisa"
                  description={ocupado === 'views' ? 'Conferindo cada view e cada campo' : views ? (viewsRuins.length ? `${viewsRuins.length} de ${views.r.views.length} precisam de ajuste. Mande os arquivos à TI ou ao suporte do Winthor e confira de novo depois.` : `As ${views.r.views.length} views têm todos os campos necessários.`) : 'Ainda não conferidas'}
                  actions={<>
                    <Button size="sm" variant="outline" onClick={materialTi} disabled={ocupado !== null || !dados.oracle.schema}>
                      {ocupado === 'ti' && <Loader2 className="animate-spin" aria-hidden="true" />}Salvar arquivos para a TI
                    </Button>
                    <Button size="sm" onClick={() => conferir()} disabled={ocupado !== null || !dados.oracle.schema}>
                      {ocupado === 'views' && <Loader2 className="animate-spin" aria-hidden="true" />}{views ? 'Conferir de novo' : 'Conferir'}
                    </Button>
                  </>}
                >
                  {views ? (
                    <ul className="divide-y divide-border">
                      {[...viewsRuins, ...views.r.views.filter((v) => v.situacao === 'ok')].map((v) => <LinhaView key={v.nome} v={v} />)}
                      <li className="flex items-start justify-between gap-4 px-4 py-3">
                        <div className="min-w-0">
                          <p className="text-body-sm font-medium text-foreground">Permissão para marcar o pedido como importado</p>
                          {!views.r.podeMarcar && <p className="selecionavel mt-1 text-body-sm text-muted-foreground">{views.r.mensagemMarcacao}</p>}
                        </div>
                        <StatusPill tone={views.r.podeMarcar ? 'success' : 'warning'}>{views.r.podeMarcar ? 'Liberada' : 'Falta liberar'}</StatusPill>
                      </li>
                    </ul>
                  ) : ocupado === 'views'
                    ? <div className="space-y-2 p-4" aria-busy="true">{[0, 1, 2, 3].map((i) => <div key={i} className="h-8 rounded-md bg-muted" />)}</div>
                    : <p className="px-4 py-3 text-body-sm text-muted-foreground">A lista das views aparece aqui depois da conferência.</p>}
                </SectionCard>
              </>
            )}

            {passo === 'wms' && (
              <>
                <SectionCard title="Acesso ao WMS CORE LogiTrack" description="A chave é criada no WMS, em Integração ERP. Sem ela, dá para salvar em simulação e completar depois.">
                  <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void testarWms(); }}>
                    <Escolhas nome="ambiente" valor={dados.wms.ambiente} mudar={(v) => mudarWms({ ambiente: v, urlBase: v === 'producao' ? ini.urlProducao : ini.dados.wms.ambiente === 'homologacao' ? ini.dados.wms.urlBase : '' })} opcoes={[
                      ['producao', 'Produção', 'Operação de verdade'], ['homologacao', 'Homologação', 'Ambiente de teste do WMS'],
                    ]} />
                    <Campo rotulo="Endereço da API" ajuda={dados.wms.ambiente === 'homologacao' ? 'Informado pelo suporte do CORE LogiTrack' : undefined}>
                      {(id) => <Input id={id} className="h-9" value={dados.wms.urlBase} onChange={(e) => mudarWms({ urlBase: e.target.value.trim() })} spellCheck={false} />}
                    </Campo>
                    <div className="grid grid-cols-2 gap-3">
                      <Campo rotulo="Chave de API" ajuda={mesmoWms ? 'Em branco, continua a que está salva' : 'Fica cifrada neste computador'}>
                        {(id) => <Input id={id} className="h-9" type="password" autoComplete="new-password" placeholder={mesmoWms ? 'Chave salva' : ''} value={dados.wms.chave} onChange={(e) => mudarWms({ chave: e.target.value.trim() })} />}
                      </Campo>
                      <Campo rotulo="Proxy (opcional)" ajuda="Só se a empresa usar. Exemplo: http://proxy:3128">
                        {(id) => <Input id={id} className="h-9" value={dados.wms.proxy} onChange={(e) => mudarWms({ proxy: e.target.value.trim() })} spellCheck={false} />}
                      </Campo>
                    </div>
                    <Button type="submit" size="sm" disabled={ocupado !== null || !dados.wms.urlBase || (!dados.wms.chave && !mesmoWms)}>
                      {ocupado === 'wms' && <Loader2 className="animate-spin" aria-hidden="true" />}
                      {ocupado === 'wms' ? 'Testando conexão' : 'Testar conexão'}
                    </Button>
                  </form>
                </SectionCard>
                {wms && <Quadro tom={wms.conectado ? 'success' : 'danger'} titulo={wms.conectado ? 'Conectado ao WMS' : 'Não conectou ao WMS'} texto={wms.mensagem} />}
              </>
            )}

            {passo === 'envio' && (
              <>
                <SectionCard title="Modo de trabalho">
                  <Escolhas nome="modo" valor={dados.modo} mudar={(modo) => setD({ ...dados, modo })} opcoes={[
                    ['simulacao', 'Simulação', 'Lê o Winthor e grava em arquivos o que seria enviado. Nada vai para o WMS.'],
                    ['normal', 'Enviar ao WMS', 'Envia de verdade e marca o pedido como importado no Winthor.'],
                  ]} />
                </SectionCard>
                <SectionCard title="O que enviar">
                  <div className="space-y-4">
                    <p className="text-body-sm text-muted-foreground">Cadastros (produtos, clientes, fornecedores, rotas e tipos) são sempre lidos.</p>
                    <Checkbox checked={dados.movimentos.ativo} onChange={(ativo) => mudarMov({ ativo })}>Pedidos, requisições e notas de entrada</Checkbox>
                    {dados.movimentos.ativo && (
                      <Campo rotulo="A partir de" ajuda="Documentos com data anterior não entram no WMS" className="w-48">
                        {(id) => <Input id={id} className="h-9" type="date" value={dados.movimentos.dataCorte} onChange={(e) => mudarMov({ dataCorte: e.target.value })} />}
                      </Campo>
                    )}
                  </div>
                </SectionCard>
                <SectionCard
                  title="De quanto em quanto tempo ler o Winthor" description="Vale a partir do momento em que você salvar"
                  actions={<Button size="sm" variant="ghost" onClick={() => setD({ ...dados, movimentos: { ...dados.movimentos, ...PADRAO.movimentos }, cadastros: PADRAO.cadastros, expediente: PADRAO.expediente })}>Restaurar padrão</Button>}
                >
                  <div className="grid grid-cols-2 gap-3">
                    <Intervalo rotulo="Cadastros" ultimaMs={demorou('cadastros')} unidade="minutos" min={5} max={1440} valor={dados.cadastros.intervaloMin} mudar={(v) => setD({ ...dados, cadastros: { intervaloMin: v } })} />
                    <Intervalo rotulo="Pedidos novos" ultimaMs={demorou('pedidos')} unidade="segundos" min={15} max={3600} valor={dados.movimentos.intervaloPedidosSeg} mudar={(v) => mudarMov({ intervaloPedidosSeg: v })} desligado={!dados.movimentos.ativo} />
                    <Intervalo rotulo="Cancelamento e mudança de pedidos" ultimaMs={demorou('situacao-pedidos')} unidade="segundos" min={30} max={3600} valor={dados.movimentos.intervaloSituacaoSeg} mudar={(v) => mudarMov({ intervaloSituacaoSeg: v })} desligado={!dados.movimentos.ativo} />
                    <Intervalo rotulo="Notas de entrada" ultimaMs={demorou('nf-entrada')} unidade="segundos" min={30} max={3600} valor={dados.movimentos.intervaloNfSeg} mudar={(v) => mudarMov({ intervaloNfSeg: v })} desligado={!dados.movimentos.ativo} />
                    <Intervalo rotulo="Notas de saída" ultimaMs={demorou('nota-saida')} unidade="segundos" min={30} max={3600} valor={dados.movimentos.intervaloNotaSaidaSeg} mudar={(v) => mudarMov({ intervaloNotaSaidaSeg: v })} desligado={!dados.movimentos.ativo} />
                  </div>
                  <div className="mt-4 space-y-3 border-t border-border pt-4">
                    <Checkbox checked={dados.expediente.ativo} onChange={(ativo) => mudarExp({ ativo })}>Ler menos fora do horário de trabalho</Checkbox>
                    {dados.expediente.ativo && (
                      <div className="grid grid-cols-3 gap-3">
                        <Hora rotulo="Começa às" valor={dados.expediente.inicio} mudar={(inicio) => mudarExp({ inicio })} />
                        <Hora rotulo="Termina às" valor={dados.expediente.fim} mudar={(fim) => mudarExp({ fim })} />
                        <Intervalo rotulo="Fora dele, ler a cada" unidade="minutos" min={1} max={240} valor={dados.expediente.intervaloForaMin} mudar={(intervaloForaMin) => mudarExp({ intervaloForaMin })} />
                      </div>
                    )}
                  </div>
                </SectionCard>
                <SectionCard title="Conciliação diária">
                  <div className="space-y-4">
                    <Checkbox checked={dados.conciliacao.ativa} onChange={(ativa) => mudarCon({ ativa })}>Comparar o Winthor com o WMS todos os dias</Checkbox>
                    {dados.conciliacao.ativa && (
                      <>
                        <div className="grid grid-cols-2 gap-3">
                          <Hora rotulo="Horário" ajuda="Hora e minuto, de preferência de madrugada" valor={dados.conciliacao.horario} mudar={(horario) => mudarCon({ horario })} />
                          <Intervalo rotulo="Documentos comparados" unidade="dias para trás" min={1} max={30} valor={dados.conciliacao.dias} mudar={(dias) => mudarCon({ dias })} />
                        </div>
                        <div>
                          <Checkbox checked={dados.conciliacao.estoque} onChange={(estoque) => mudarCon({ estoque })}>Comparar também o estoque</Checkbox>
                          <p className="mt-1 text-caption text-muted-foreground">Ligue depois da contagem inicial no WMS. Antes disso, quase tudo aparece como diferença.</p>
                        </div>
                      </>
                    )}
                  </div>
                </SectionCard>
                <SectionCard title="Fuso da filial">
                  <Campo rotulo="Fuso" ajuda="As datas dos documentos do Winthor são lidas neste fuso" className="max-w-sm">
                    {(id) => (
                      <select id={id} className={campo} value={dados.fuso} onChange={(e) => setD({ ...dados, fuso: e.target.value })}>
                        {!FUSOS.some(([f]) => f === dados.fuso) && <option value={dados.fuso}>{dados.fuso}</option>}
                        {FUSOS.map(([f, nome]) => <option key={f} value={f}>{nome}</option>)}
                      </select>
                    )}
                  </Campo>
                </SectionCard>
              </>
            )}

            {passo === 'salvar' && (
              <>
                <SectionCard title="Confira antes de salvar" flush>
                  <dl className="divide-y divide-border">
                    <Resumo rotulo="Banco" valor={`${dados.oracle.servidor}:${dados.oracle.porta}/${dados.oracle.servico} · ${dados.oracle.usuario}`} situacao={situacao.banco ?? { tom: 'warning', rotulo: 'Não testado' }} />
                    <Resumo rotulo="Winthor" valor={`Esquema ${dados.oracle.schema || 'não escolhido'} · filial ${dados.oracle.filial || 'não informada'}`} situacao={situacao.views ?? { tom: 'warning', rotulo: 'Views não conferidas' }} />
                    <Resumo rotulo="WMS" valor={dados.wms.ambiente === 'producao' ? 'Produção' : 'Homologação'} situacao={situacao.wms ?? { tom: 'warning', rotulo: 'Não testado' }} />
                    <Resumo rotulo="Modo" valor={dados.modo === 'normal' ? 'Enviar ao WMS' : 'Simulação, nada é enviado'} />
                    <Resumo rotulo="Envia" valor={dados.movimentos.ativo ? `Cadastros, pedidos e notas a partir de ${dados.movimentos.dataCorte.split('-').reverse().join('/') || 'data não informada'}` : 'Só cadastros'} />
                    <Resumo rotulo="Conciliação" valor={dados.conciliacao.ativa ? `Todo dia às ${dados.conciliacao.horario}, ${dados.conciliacao.estoque ? 'documentos e estoque' : 'só documentos'}` : 'Desligada'} />
                  </dl>
                </SectionCard>
                {viewsRuins.length > 0 && <Quadro tom="warning" titulo="As views ainda precisam de ajuste" texto="Você pode salvar assim mesmo. A leitura que depende de uma view incompleta fica parada, com o motivo no painel, e começa sozinha quando a TI corrigir." />}
                {falta.length > 0 && <Quadro tom="warning" titulo="Antes de salvar" texto={falta.join('\n')} />}
                {erroSalvar && <Quadro tom="danger" titulo="Não foi salvo" texto={erroSalvar} />}
                <p className="text-body-sm text-muted-foreground">O Windows vai pedir permissão de administrador. A senha e a chave ficam cifradas e só abrem neste computador.</p>
              </>
            )}
          </div>
        </main>
      </div>
      <Rodape status={status}>
        {aoFechar && <Button size="sm" variant="ghost" onClick={aoFechar} disabled={ocupado !== null}>Cancelar</Button>}
        {indice > 0 && <Button size="sm" variant="outline" onClick={() => irPara(PASSOS[indice - 1]![0])} disabled={ocupado !== null}>Voltar</Button>}
        {passo === 'salvar'
          ? <Button size="sm" onClick={salvar} disabled={ocupado !== null || falta.length > 0}>{ocupado === 'salvar' && <Loader2 className="animate-spin" aria-hidden="true" />}Salvar configuração</Button>
          : <Button size="sm" variant={passo === 'banco' && !podeAvancar ? 'outline' : 'default'} onClick={() => irPara(PASSOS[indice + 1]![0])} disabled={ocupado !== null || !podeAvancar}>Continuar</Button>}
      </Rodape>
    </div>
  );
}

function Campo({ rotulo, ajuda, alerta, className, children }: { rotulo: string; ajuda?: string; alerta?: string; className?: string; children: (id: string) => React.ReactNode }) {
  const id = useId();
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1 block text-body-sm font-medium text-foreground">{rotulo}</label>
      {children(id)}
      {ajuda && <p className="mt-1 text-caption text-muted-foreground">{ajuda}</p>}
      {alerta && <p className="mt-1 text-caption text-warning">{alerta}</p>}
    </div>
  );
}

function CampoFilial({ dados, banco, mudar, daView }: { dados: DadosConfiguracao; banco: ResultadoOracle | null; mudar: (f: string) => void; daView: string | null }) {
  const filiais = banco?.esquemas?.find((e) => e.nome === dados.oracle.schema)?.filiais ?? [];
  const ajuda = daView ? `As views deste banco são da filial ${daView}` : 'Número da filial que usa o WMS';
  return (
    <Campo rotulo="Filial" ajuda={ajuda}>
      {(id) => filiais.length ? (
        <select id={id} className={campo} value={dados.oracle.filial} onChange={(e) => mudar(e.target.value)}>
          {!filiais.some((f) => f.codigo === dados.oracle.filial) && <option value={dados.oracle.filial}>{dados.oracle.filial || 'Escolha'}</option>}
          {filiais.map((f) => <option key={f.codigo} value={f.codigo}>{f.codigo} · {f.nome}</option>)}
        </select>
      ) : <Input id={id} className="h-9 tabular-nums" inputMode="numeric" value={dados.oracle.filial} onChange={(e) => mudar(e.target.value.replace(/\D/g, ''))} />}
    </Campo>
  );
}

const SITUACAO_VIEW: Record<SituacaoView['situacao'], [Tone, string]> = {
  ok: ['success', 'Completa'], falta: ['danger', 'Não encontrada'], campos: ['danger', 'Faltam campos'], erro: ['danger', 'Com erro'],
};

function LinhaView({ v }: { v: SituacaoView }) {
  const soTipo = v.campos.length > 0 && v.campos.every((c) => c.problema === 'tipo');
  const [tom, rotulo] = SITUACAO_VIEW[v.situacao];
  return (
    <li className="px-4 py-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-body-sm font-medium text-foreground">{v.titulo}</p>
          <p className="selecionavel font-mono text-caption text-muted-foreground">{v.nome}{v.situacao === 'ok' && ` · ${v.totalCampos} campos`}</p>
        </div>
        <StatusPill tone={tom}>{soTipo ? 'Tipo errado' : rotulo}</StatusPill>
      </div>
      {(v.situacao === 'falta' || v.situacao === 'erro') && <p className="selecionavel mt-1 text-body-sm text-muted-foreground">{v.mensagem}</p>}
      {v.campos.length > 0 && (
        <table className="selecionavel mt-2 w-full text-body-sm">
          <thead><tr className="text-left text-caption text-muted-foreground"><th className="py-1 pr-3 font-medium">Campo</th><th className="py-1 pr-3 font-medium">Para que serve</th><th className="py-1 font-medium">O que fazer</th></tr></thead>
          <tbody>
            {v.campos.map((c) => (
              <tr key={c.nome} className="border-t border-border align-top">
                <td className="py-1.5 pr-3 font-mono text-caption text-foreground">{c.nome}</td>
                <td className="py-1.5 pr-3 text-muted-foreground">{c.para}</td>
                <td className="py-1.5 text-foreground">{c.problema === 'falta' ? 'Criar na view' : `É ${c.encontrado}, deveria ser ${c.esperado}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </li>
  );
}

function Escolhas<T extends string>({ nome, valor, mudar, opcoes }: { nome: string; valor: T; mudar: (v: T) => void; opcoes: [T, string, string][] }) {
  return (
    <div role="radiogroup" className="grid grid-cols-2 gap-3">
      {opcoes.map(([v, titulo, texto]) => (
        <label key={v} className={cn('flex cursor-pointer items-start gap-2 rounded-md border p-3', v === valor ? 'border-primary' : 'border-border')}>
          <input type="radio" name={nome} className="mt-1 accent-[hsl(var(--primary))]" checked={v === valor} onChange={() => mudar(v)} />
          <span><span className="block text-body font-medium text-foreground">{titulo}</span><span className="block text-body-sm text-muted-foreground">{texto}</span></span>
        </label>
      ))}
    </div>
  );
}

function Hora({ rotulo, ajuda, valor, mudar }: { rotulo: string; ajuda?: string; valor: string; mudar: (v: string) => void }) {
  return (
    <Campo rotulo={rotulo} ajuda={ajuda}>
      {(id) => <Input id={id} className="h-9 tabular-nums" inputMode="numeric" maxLength={5} value={valor} onChange={(e) => mudar(e.target.value.replace(/[^\d:]/g, ''))} onBlur={(e) => mudar(normalizarHora(e.target.value))} />}
    </Campo>
  );
}

/** Aceita digitar livremente e corrige para o limite ao sair do campo. */
function Intervalo({ rotulo, unidade, min, max, valor, mudar, desligado, ultimaMs }: { ultimaMs?: number | null; rotulo: string; unidade: string; min: number; max: number; valor: number; mudar: (v: number) => void; desligado?: boolean }) {
  const [texto, setTexto] = useState(String(valor));
  useEffect(() => setTexto(String(valor)), [valor]);
  function sair() {
    const v = Math.min(max, Math.max(min, Number(texto) || min));
    setTexto(String(v));
    mudar(v);
  }
  // Sugere o dobro da última leitura, no próprio limite do campo.
  const unidadeMs = unidade === 'minutos' ? 60_000 : 1_000;
  const pesada = !desligado && lenta(ultimaMs, valor * unidadeMs);
  const sugestao = Math.min(max, Math.ceil(((ultimaMs ?? 0) * 2) / unidadeMs / 5) * 5);
  const demora = ultimaMs != null && !desligado ? `. A última levou ${duracao(ultimaMs)}` : '';
  return (
    <Campo rotulo={rotulo} ajuda={`Em ${unidade}, de ${min} a ${max.toLocaleString('pt-BR')}${demora}`} alerta={pesada ? `A leitura ocupa mais da metade do intervalo e pesa no banco. Use ${sugestao} ou mais.` : undefined}>
      {(id) => <Input id={id} className="h-9 tabular-nums" inputMode="numeric" disabled={desligado} value={texto} onChange={(e) => setTexto(e.target.value.replace(/\D/g, ''))} onBlur={sair} />}
    </Campo>
  );
}

function Resumo({ rotulo, valor, situacao }: { rotulo: string; valor: string; situacao?: { tom: Tone; rotulo: string } }) {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <dt className="w-24 shrink-0 text-body-sm text-muted-foreground">{rotulo}</dt>
      <dd className="selecionavel min-w-0 flex-1 break-words text-body-sm text-foreground">{valor}</dd>
      {situacao && <dd><StatusPill tone={situacao.tom}>{situacao.rotulo}</StatusPill></dd>}
    </div>
  );
}
