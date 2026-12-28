/* =====================================================================
   CORE LogiTrack x Winthor — Fase A — Etapa E1
   02_views_wms_clt.sql                                   versão 1.3
   Oracle 19 · tabelas do Winthor no schema {{ESQUEMA}} · filial {{FILIAL}}

   ONDE AS VIEWS SÃO CRIADAS
   Sempre no schema {{ESQUEMA}} (nome explícito em cada CREATE), junto das
   tabelas do Winthor, qualquer que seja o usuário que aplicar o script.
   Quem aplica precisa de CREATE ANY VIEW (o SYSTEM tem) ou ser o {{ESQUEMA}}.
   O usuário do conector depois só precisa de SELECT nas views
   {{ESQUEMA}}.WMS_CLT_* e UPDATE em {{ESQUEMA}}.PCPEDC.

   O QUE ESTE SCRIPT FAZ
   Cria 15 views novas, todas com prefixo WMS_CLT_, que o conector do
   LogiTrack vai ler. Não altera nenhuma tabela e não mexe nas views
   antigas (WMS_PEDIDOSCAB, WMS_PRODUTOS etc.), que continuam como estão.

   ANTES DE APLICAR
   1. Rode 01_precheck_colunas.sql. Ele precisa voltar ZERO linhas.
   2. Aplique em homologação primeiro, se houver.

   PADRÕES ADOTADOS EM TODAS AS VIEWS
   - Valores e quantidades saem como NUMBER puro (sem REPLACE de vírgula).
     O conector converte para JSON com ponto decimal.
   - Datas saem como DATE. O conector envia com fuso -03:00.
   - CODIGO_ERP é a chave que o LogiTrack usa para não duplicar nada.
     Formato: WTH-<TIPO>-<código do Winthor>. Nunca muda depois de enviado.
   - Filial fixa '{{FILIAL}}' (preenchida pelo comando "conector gerar-sql").
   - CREATE OR REPLACE VIEW sem FORCE: se alguma coluna não existir, o
     erro aparece na hora em vez de criar a view inválida.

   COMO DESFAZER (rollback)
   Ver o bloco "ROLLBACK" no fim do arquivo. Remover as views não afeta
   nenhum outro processo do Winthor.
   ===================================================================== */


/* ---------------------------------------------------------------------
   1. WMS_CLT_TIPOS_MOVIMENTO
   Lista fixa dos tipos de entrada e saída que o LogiTrack precisa ter
   cadastrados antes de receber NFs e pedidos. Fica no Oracle para o
   cliente enxergar e ajustar as descrições se quiser.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_tipos_movimento AS
          SELECT 'WTH-TE-E'     AS codigo_erp, 'ENTRADA' AS direcao, 'E'  AS codoper, 'Entrada de compra'              AS descricao, 1 AS realiza_conferencia FROM dual
UNION ALL SELECT 'WTH-TE-EB',   'ENTRADA', 'EB', 'Entrada bonificada',              1 FROM dual
UNION ALL SELECT 'WTH-TE-ET',   'ENTRADA', 'ET', 'Entrada por transferência',       1 FROM dual
UNION ALL SELECT 'WTH-TE-EF',   'ENTRADA', 'EF', 'Entrada EF (Winthor)',            1 FROM dual
UNION ALL SELECT 'WTH-TE-ER',   'ENTRADA', 'ER', 'Entrada ER (Winthor)',            1 FROM dual
UNION ALL SELECT 'WTH-TE-ED',   'ENTRADA', 'ED', 'Entrada por devolução de cliente',1 FROM dual
UNION ALL SELECT 'WTH-TS-VENDA','SAIDA',   NULL, 'Pedido de venda',                 1 FROM dual
UNION ALL SELECT 'WTH-TS-REQ',  'SAIDA',   NULL, 'Requisição de consumo',           1 FROM dual;


/* ---------------------------------------------------------------------
   2. WMS_CLT_ROTAS
   Rota de expedição (PCROTAEXP). É a única definição de "rota" usada
   pela integração — clientes e pedidos apontam para ela pela praça.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_rotas AS
SELECT 'WTH-ROTA-' || TO_CHAR(r.codrota) AS codigo_erp,
       r.codrota                         AS codrota,
       TRIM(r.descricao)                 AS descricao,
       1                                 AS ativo
  FROM {{esquema}}.pcrotaexp r;


/* ---------------------------------------------------------------------
   3. WMS_CLT_GRUPOS
   Departamento do Winthor (PCDEPTO) = grupo de produto no LogiTrack.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_grupos AS
SELECT 'WTH-GRP-' || TO_CHAR(d.codepto) AS codigo_erp,
       d.codepto                        AS codepto,
       TRIM(d.descricao)                AS descricao,
       1                                AS ativo
  FROM {{esquema}}.pcdepto d;


/* ---------------------------------------------------------------------
   4. WMS_CLT_PARCEIROS
   Fornecedores + clientes + a própria filial (parceiro interno usado
   nas requisições de consumo), numa lista só.

   - Cliente que devolve mercadoria NÃO vira um fornecedor separado:
     a NF de devolução aponta para o mesmo WTH-CLI-<codcli>.
   - CNPJ/CPF e CEP só com dígitos.
   - Cidade e UF vêm de PCCIDADE pelo código IBGE (as views antigas não
     traziam); para clientes, cai no texto MUNICENT/ESTENT se faltar.
   - Excluídos nos últimos 90 dias vêm com ATIVO = 0, para o LogiTrack
     desativar. Excluídos há mais tempo não vêm.
   - Veículos NÃO são parceiros (ver documento do projeto, decisão 4).
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_parceiros AS
WITH cid AS (
    SELECT codibge,
           MAX(TRIM(nomecidade)) AS nomecidade,
           MAX(TRIM(uf))         AS uf
      FROM {{esquema}}.pccidade
     WHERE codibge IS NOT NULL
     GROUP BY codibge
)
SELECT 'FORN'                                        AS origem,
       f.codfornec                                   AS codigo_origem,
       'WTH-FORN-' || TO_CHAR(f.codfornec)           AS codigo_erp,
       'FORNECEDOR'                                  AS tipo_parceiro,
       CASE WHEN f.tipopessoa = 'J' THEN 'J' ELSE 'F' END AS tipo_pessoa,
       REGEXP_REPLACE(f.cgc, '[^0-9]', '')           AS cnpj_cpf,
       TRIM(f.fornecedor)                            AS razao_social,
       TRIM(f.fantasia)                              AS nome_fantasia,
       TRIM(f.ender)                                 AS endereco,
       CAST(NULL AS VARCHAR2(20))                    AS numero,
       TRIM(f.complementoend)                        AS complemento,
       TRIM(f.bairro)                                AS bairro,
       cid.nomecidade                                AS cidade,
       cid.uf                                        AS uf,
       REGEXP_REPLACE(f.cep, '[^0-9]', '')           AS cep,
       CAST(NULL AS VARCHAR2(60))                    AS rota_codigo_erp,
       CASE WHEN f.dtexclusao IS NULL THEN 1 ELSE 0 END AS ativo,
       f.dtexclusao                                  AS dt_exclusao
  FROM {{esquema}}.pcfornec f
  LEFT JOIN cid ON cid.codibge = f.codmunicipio
 WHERE f.dtexclusao IS NULL
    OR f.dtexclusao >= TRUNC(SYSDATE) - 90
UNION ALL
SELECT 'CLI',
       c.codcli,
       'WTH-CLI-' || TO_CHAR(c.codcli),
       'CLIENTE',
       CASE WHEN c.tipofj = 'F' THEN 'F' ELSE 'J' END,
       REGEXP_REPLACE(c.cgcent, '[^0-9]', ''),
       TRIM(c.cliente),
       TRIM(c.fantasia),
       TRIM(c.enderent),
       SUBSTR(TRIM(TO_CHAR(c.numeroent)), 1, 20),
       TRIM(c.complementoent),
       TRIM(c.bairroent),
       COALESCE(cid.nomecidade, TRIM(c.municent)),
       COALESCE(cid.uf, TRIM(c.estent)),
       REGEXP_REPLACE(c.cepent, '[^0-9]', ''),
       CASE WHEN pr.rota IS NOT NULL THEN 'WTH-ROTA-' || TO_CHAR(pr.rota) END,
       CASE WHEN c.dtexclusao IS NULL THEN 1 ELSE 0 END,
       c.dtexclusao
  FROM {{esquema}}.pcclient c
  LEFT JOIN cid     ON cid.codibge = c.codmunicipio
  LEFT JOIN {{esquema}}.pcpraca pr ON pr.codpraca = c.codpraca
 WHERE c.dtexclusao IS NULL
    OR c.dtexclusao >= TRUNC(SYSDATE) - 90
UNION ALL
SELECT 'INTERNO',
       CAST(NULL AS NUMBER),
       'WTH-INTERNO',
       'CLIENTE',
       'J',
       REGEXP_REPLACE(fl.cgc, '[^0-9]', ''),
       TRIM(fl.razaosocial),
       TRIM(fl.fantasia),
       TRIM(fl.endereco),
       SUBSTR(TRIM(TO_CHAR(fl.numero)), 1, 20),
       CAST(NULL AS VARCHAR2(60)),
       TRIM(fl.bairro),
       cid.nomecidade,
       cid.uf,
       REGEXP_REPLACE(fl.cep, '[^0-9]', ''),
       CAST(NULL AS VARCHAR2(60)),
       1,
       CAST(NULL AS DATE)
  FROM {{esquema}}.pcfilial fl
  LEFT JOIN cid ON cid.codibge = fl.codmun
 WHERE fl.codigo = '{{FILIAL}}';


/* ---------------------------------------------------------------------
   5. WMS_CLT_PRODUTOS
   - DESCRICAO sem a marca concatenada; MARCA vem separada.
   - SKU = código do produto; REFERENCIA = código de fábrica (ou o código
     do produto quando não houver).
   - TIPO_CONTROLE = UNIDADE e TIPO_SEPARACAO = FRACIONADO: o cliente não
     controla lote/validade no ERP. No LogiTrack esses dois campos serão
     configurados como "somente na criação", para não apagar o que o
     cliente ajustar no WMS.
   - ATIVO = 0 quando fora de linha (OBS2 = 'FL') ou excluído.
   - FORNECEDOR_ATIVO = 0 avisa que o fornecedor padrão está excluído:
     o LogiTrack exige fornecedor válido, então o conector segura esse
     produto em quarentena com o motivo.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_produtos AS
SELECT 'WTH-PROD-' || TO_CHAR(p.codprod)              AS codigo_erp,
       p.codprod                                      AS codprod,
       TO_CHAR(p.codprod)                             AS sku,
       TRIM(p.descricao)                              AS descricao,
       NVL(TRIM(p.codfab), TO_CHAR(p.codprod))        AS referencia,
       TRIM(m.marca)                                  AS marca,
       p.codepto                                      AS codepto,
       CASE WHEN p.codepto IS NOT NULL
            THEN 'WTH-GRP-' || TO_CHAR(p.codepto) END AS grupo_codigo_erp,
       p.codfornec                                    AS codfornec,
       CASE WHEN p.codfornec IS NOT NULL
            THEN 'WTH-FORN-' || TO_CHAR(p.codfornec) END AS fornecedor_codigo_erp,
       CASE WHEN f.codfornec IS NOT NULL AND f.dtexclusao IS NULL
            THEN 1 ELSE 0 END                         AS fornecedor_ativo,
       'UNIDADE'                                      AS tipo_controle,
       'FRACIONADO'                                   AS tipo_separacao,
       UPPER(TRIM(p.unidade))                         AS unidade_venda,
       p.pesobruto                                    AS peso_bruto,
       p.pesoliq                                      AS peso_liquido,
       p.nbm                                          AS ncm,
       CASE WHEN p.dtexclusao IS NULL AND NVL(p.obs2, '#') <> 'FL'
            THEN 1 ELSE 0 END                         AS ativo,
       p.dtexclusao                                   AS dt_exclusao
  FROM {{esquema}}.pcprodut p
  LEFT JOIN {{esquema}}.pcmarca  m ON m.codmarca  = p.codmarca
  LEFT JOIN {{esquema}}.pcfornec f ON f.codfornec = p.codfornec
 WHERE p.dtexclusao IS NULL
    OR p.dtexclusao >= TRUNC(SYSDATE) - 90;


/* ---------------------------------------------------------------------
   6. WMS_CLT_EMBALAGENS
   Junta as DUAS fontes de embalagem do Winthor, como combinado:
     a) PCPRODUT — embalagem de venda (CODAUXILIAR, UNIDADE, QTUNIT)
                   e embalagem master  (CODAUXILIAR2, UNIDADEMASTER, QTUNITCX)
     b) PCEMBALAGEM — embalagens extras da filial {{FILIAL}}

   Regras:
   - Uma linha por produto + código de barras. Se o mesmo código aparecer
     nas duas tabelas, vale o PCPRODUT (prioridade: venda > master >
     PCEMBALAGEM).
   - Embalagem de venda sem código de barras usa o código do produto
     (EAN_ORIGEM = 'CODPROD'), porque o LogiTrack exige um código.
     Master e PCEMBALAGEM sem código de barras ficam de fora.
   - FATOR_VALIDO = 0 quando o fator não é inteiro >= 1 (ex.: 0,5 KG).
     Só informativo: o conector envia o fator como está (fracionado
     permitido) e só descarta fator <= 0, com aviso de saneamento.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_embalagens AS
WITH prod AS (
    SELECT p.*
      FROM {{esquema}}.pcprodut p
     WHERE p.dtexclusao IS NULL
        OR p.dtexclusao >= TRUNC(SYSDATE) - 90
),
fontes AS (
    SELECT p.codprod,
           1                                          AS prioridade,
           'PCPRODUT_VENDA'                           AS origem,
           CAST(NULL AS VARCHAR2(10))                 AS codfilial_origem,
           NULLIF(TRIM(TO_CHAR(p.codauxiliar)), '0')  AS ean,
           UPPER(TRIM(p.unidade))                     AS unidade,
           TRIM(p.embalagem)                          AS descricao_embalagem,
           p.qtunit                                   AS fator,
           p.pesobruto                                AS peso_bruto,
           p.pesoliq                                  AS peso_liquido
      FROM prod p
    UNION ALL
    SELECT p.codprod,
           2,
           'PCPRODUT_MASTER',
           CAST(NULL AS VARCHAR2(10)),
           NULLIF(TRIM(TO_CHAR(p.codauxiliar2)), '0'),
           UPPER(TRIM(p.unidademaster)),
           TRIM(p.embalagemmaster),
           p.qtunitcx,
           CAST(NULL AS NUMBER),
           CAST(NULL AS NUMBER)
      FROM prod p
     WHERE NVL(p.qtunitcx, 0) > 0
    UNION ALL
    SELECT e.codprod,
           3,
           'PCEMBALAGEM',
           TO_CHAR(e.codfilial),
           NULLIF(TRIM(TO_CHAR(e.codauxiliar)), '0'),
           UPPER(TRIM(e.unidade)),
           TRIM(e.embalagem),
           e.qtunit,
           CAST(NULL AS NUMBER),
           CAST(NULL AS NUMBER)
      FROM {{esquema}}.pcembalagem e
      JOIN prod p ON p.codprod = e.codprod
     WHERE TO_CHAR(e.codfilial) = '{{FILIAL}}'
),
ajustado AS (
    SELECT f.*,
           CASE WHEN f.ean IS NULL AND f.prioridade = 1
                THEN TO_CHAR(f.codprod) ELSE f.ean END       AS ean_final,
           CASE WHEN f.ean IS NULL AND f.prioridade = 1
                THEN 'CODPROD' ELSE 'EAN' END                AS ean_origem
      FROM fontes f
),
unico AS (
    SELECT a.*,
           ROW_NUMBER() OVER (PARTITION BY a.codprod, a.ean_final
                              ORDER BY a.prioridade) AS rn
      FROM ajustado a
     WHERE a.ean_final IS NOT NULL
)
SELECT 'WTH-EMB-' || TO_CHAR(u.codprod) || '-' || u.ean_final AS codigo_erp,
       'WTH-PROD-' || TO_CHAR(u.codprod)                      AS produto_codigo_erp,
       u.codprod                                              AS codprod,
       u.origem                                               AS origem,
       u.codfilial_origem                                     AS codfilial_origem,
       u.ean_final                                            AS ean,
       u.ean_origem                                           AS ean_origem,
       NVL(u.unidade, 'UN')                                   AS embalagem,
       u.descricao_embalagem                                  AS descricao_embalagem,
       u.fator                                                AS fator,
       CASE WHEN u.fator >= 1 AND u.fator = TRUNC(u.fator)
            THEN 1 ELSE 0 END                                 AS fator_valido,
       u.peso_bruto                                           AS peso_bruto,
       u.peso_liquido                                         AS peso_liquido
  FROM unico u
 WHERE u.rn = 1;


/* ---------------------------------------------------------------------
   7. WMS_CLT_NFENT  (cabeçalho da NF de entrada)
   - Chave única: NUMTRANSENT (a view antiga usava NUMNOTA, que repete
     entre fornecedores e séries).
   - Mesmos CODOPER no cabeçalho e nos itens (a view antiga trazia
     S/ST/SR só no cabeçalho, gerando NF sem item).
   - Devolução de cliente (ED) aponta para WTH-CLI-<codigo>; as demais
     para WTH-FORN-<codigo>.
   - CANCELADA = 1 quando todos os itens da NF estão cancelados no
     Winthor (DTCANCEL). O conector usa isso para cancelar no LogiTrack.
   - QTD_CODOPER > 1 indica NF com operações misturadas: o conector
     segura a NF em quarentena para análise.
   O conector SEMPRE filtra por DATA_ENTRADA (janela móvel) ou por
   NUMTRANSENT; nunca lê a view inteira.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_nfent AS
SELECT 'WTH-NFE-' || TO_CHAR(n.numtransent)                  AS codigo_erp,
       n.numtransent                                         AS numtransent,
       n.numnota                                             AS numero_nota,
       TRIM(n.serie)                                         AS serie,
       TRIM(n.chavenfe)                                      AS chave_nfe,
       n.especie                                             AS especie,
       n.dtemissao                                           AS data_emissao,
       n.dtent                                               AS data_entrada,
       MAX(m.codoper)                                        AS codoper,
       'WTH-TE-' || MAX(m.codoper)                           AS tipo_entrada_codigo_erp,
       n.codfornec                                           AS codigo_parceiro_origem,
       CASE WHEN MAX(m.codoper) = 'ED' THEN 'WTH-CLI-' ELSE 'WTH-FORN-' END
         || TO_CHAR(n.codfornec)                             AS parceiro_codigo_erp,
       ROUND(SUM(CASE WHEN m.dtcancel IS NULL
                      THEN m.qt * NVL(m.punit, 0) ELSE 0 END), 2) AS valor_total_produtos,
       n.vltotal                                             AS valor_total_nota,
       COUNT(DISTINCT CASE WHEN m.dtcancel IS NULL THEN m.codprod END) AS qtd_itens,
       COUNT(DISTINCT m.codoper)                             AS qtd_codoper,
       CASE WHEN COUNT(CASE WHEN m.dtcancel IS NULL THEN 1 END) = 0
            THEN 1 ELSE 0 END                                AS cancelada,
       SUM(CASE WHEN m.dtcancel IS NULL
                THEN ORA_HASH(TO_CHAR(m.codprod) || '|' || TO_CHAR(m.qt) || '|' || TO_CHAR(m.punit)
                              || '|' || m.unidade || '|' || m.codoper) END) AS assinatura_itens
  FROM {{esquema}}.pcnfent n
  JOIN {{esquema}}.pcmov   m ON m.numtransent = n.numtransent
 WHERE m.codoper IN ('E', 'EB', 'ET', 'EF', 'ER', 'ED')
   AND TO_CHAR(m.codfilial) = '{{FILIAL}}'
   AND NVL(n.especie, '#') <> 'OE'
 GROUP BY n.numtransent, n.numnota, n.serie, n.chavenfe, n.especie,
          n.dtemissao, n.dtent, n.codfornec, n.vltotal;


/* ---------------------------------------------------------------------
   8. WMS_CLT_NFENT_ITEM  (itens da NF de entrada)
   Um item por produto por NF (linhas repetidas do mesmo produto são
   somadas; o LogiTrack faria isso de qualquer forma). Itens cancelados
   não entram. Quantidade na unidade do PCMOV.
   O conector SEMPRE filtra por NUMTRANSENT.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_nfent_item AS
SELECT 'WTH-NFE-' || TO_CHAR(m.numtransent)                  AS documento_codigo_erp,
       m.numtransent                                         AS numtransent,
       m.codprod                                             AS codprod,
       'WTH-PROD-' || TO_CHAR(m.codprod)                     AS produto_codigo_erp,
       MAX(UPPER(TRIM(m.unidade)))                           AS unidade,
       SUM(m.qt)                                             AS quantidade,
       ROUND(SUM(m.qt * NVL(m.punit, 0)) / NULLIF(SUM(m.qt), 0), 6) AS valor_unitario,
       ROUND(SUM(m.qt * NVL(m.punit, 0)), 2)                 AS valor_total
  FROM {{esquema}}.pcmov   m
  JOIN {{esquema}}.pcnfent n ON n.numtransent = m.numtransent
 WHERE m.codoper IN ('E', 'EB', 'ET', 'EF', 'ER', 'ED')
   AND TO_CHAR(m.codfilial) = '{{FILIAL}}'
   AND m.dtcancel IS NULL
   AND NVL(n.especie, '#') <> 'OE'
 GROUP BY m.numtransent, m.codprod;


/* ---------------------------------------------------------------------
   9. WMS_CLT_PEDIDOS_TODOS e WMS_CLT_PEDIDOS  (pedidos de venda + requisições)
   WMS_CLT_PEDIDOS_TODOS traz também o pedido já importado e o faturado. O conector
   usa para reenviar o pedido alterado depois de ir ao WMS (sempre pelo NUMERO) e,
   uma vez por dia, para a conciliação (sempre por DATA_PEDIDO, últimos dias).
   Pedidos: mantidos os filtros atuais, como combinado —
     POSICAO IN ('L','M'), TIPOVENDA = 'VV', CONDVENDA = 10, filial {{FILIAL}} —
     e LOCALIZACAOPEDIDO IS NULL (ainda não importado pelo WMS).
     Depois de aceito pelo LogiTrack, o conector grava
     LOCALIZACAOPEDIDO = 'WMS' e DTWMS (ver bloco no fim do arquivo),
     e o pedido sai desta view.
   Requisições: SITUACAO = 'L', filial {{FILIAL}}. Não há campo de marcação;
     o conector controla o que já foi enviado na fila local.

   Correções em relação à WMS_PEDIDOSCAB:
   - Colunas do UNION alinhadas (cliente/vendedor/carga trocados antes).
   - CODIGO_ERP distingue pedido (WTH-PED-) de requisição (WTH-REQ-).
   - Rota pela praça de entrega; sem endereço de entrega, praça do pedido.
   - Pedido cancelado (DTCANCEL) não entra.
   - Carga, placa e veículo vêm do PCCARREG/PCVEICUL (a view
     WMS_CARREGAMENTO deixa de ser necessária).
   - PRIORIDADE_WINTHOR mantém a regra antiga (ORIGEMPED = 'R' -> 0).
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_pedidos_todos AS
SELECT 'PED'                                                 AS origem,
       c.numped                                              AS numero,
       'WTH-PED-' || TO_CHAR(c.numped)                       AS codigo_erp,
       c.numped                                              AS numero_pedido,
       c.codcli                                              AS codigo_parceiro_origem,
       'WTH-CLI-' || TO_CHAR(c.codcli)                       AS parceiro_codigo_erp,
       'WTH-TS-VENDA'                                        AS tipo_saida_codigo_erp,
       COALESCE(c.dtemissaomapa, c.data)                     AS data_emissao,
       c.vltotal                                             AS valor_pedido,
       CASE WHEN pr.rota IS NOT NULL
            THEN 'WTH-ROTA-' || TO_CHAR(pr.rota) END         AS rota_codigo_erp,
       CASE WHEN NVL(c.numcar, 0) > 0 AND NVL(c.origemped, '#') <> 'R'
            THEN c.numcar END                                AS numcar,
       TRIM(v.placa)                                         AS placa,
       TRIM(v.descricao)                                     AS veiculo,
       TRIM(u.nome)                                          AS vendedor,
       CASE WHEN c.origemped = 'R' THEN 0 ELSE 1 END         AS prioridade_winthor,
       c.posicao                                             AS posicao,
       c.origemped                                           AS origemped,
       (SELECT COUNT(*) FROM {{esquema}}.pcpedi i WHERE i.numped = c.numped) AS qtd_itens,
       c.localizacaopedido                                   AS localizacaopedido,
       c.data                                                AS data_pedido
  FROM {{esquema}}.pcpedc c
  LEFT JOIN {{esquema}}.pcclientendent ent ON ent.codendentcli = c.codendentcli
  LEFT JOIN {{esquema}}.pcpraca  pr ON pr.codpraca   = COALESCE(ent.codpracaent, c.codpraca)
  LEFT JOIN {{esquema}}.pccarreg cg ON cg.numcar     = c.numcar
                       AND NVL(c.numcar, 0) > 0
  LEFT JOIN {{esquema}}.pcveicul v  ON v.codveiculo  = cg.codveiculo
  LEFT JOIN {{esquema}}.pcusuari u  ON u.codusur     = c.codusur
 WHERE c.posicao IN ('L', 'M', 'F')
   AND TO_CHAR(c.codfilial) = '{{FILIAL}}'
   AND c.tipovenda = 'VV'
   AND c.condvenda = 10
   AND c.dtcancel IS NULL
UNION ALL
SELECT 'REQ',
       r.numprerequisicao,
       'WTH-REQ-' || TO_CHAR(r.numprerequisicao),
       r.numprerequisicao,
       CAST(NULL AS NUMBER),
       'WTH-INTERNO',
       'WTH-TS-REQ',
       r.data,
       0,
       CAST(NULL AS VARCHAR2(60)),
       CAST(NULL AS NUMBER),
       CAST(NULL AS VARCHAR2(20)),
       CAST(NULL AS VARCHAR2(100)),
       TRIM(e.nome),
       1,
       r.situacao,
       CAST(NULL AS VARCHAR2(10)),
       (SELECT COUNT(*) FROM {{esquema}}.pcprereqmatconsumoi i
         WHERE i.numprerequisicao = r.numprerequisicao),
       CAST(NULL AS VARCHAR2(20)),
       r.data
  FROM {{esquema}}.pcprereqmatconsumoc r
  LEFT JOIN {{esquema}}.pcempr e ON e.matricula = r.codfuncreq
 WHERE r.situacao = 'L'
   AND TO_CHAR(r.codfilial) = '{{FILIAL}}';

/* Só o que ainda não foi importado pelo WMS: é o que o conector lê a cada minuto. */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_pedidos AS
SELECT origem, numero, codigo_erp, numero_pedido, codigo_parceiro_origem, parceiro_codigo_erp,
       tipo_saida_codigo_erp, data_emissao, valor_pedido, rota_codigo_erp, numcar, placa, veiculo,
       vendedor, prioridade_winthor, posicao, origemped, qtd_itens
  FROM {{esquema}}.wms_clt_pedidos_todos
 WHERE localizacaopedido IS NULL
   AND posicao IN ('L', 'M');


/* ---------------------------------------------------------------------
   10. WMS_CLT_PEDIDOS_ITEM
   Itens de pedidos e requisições. Sem filtro de posição de propósito:
   o conector também usa esta view para comparar itens de pedidos já
   enviados (detecção de alteração).
   O conector SEMPRE filtra por ORIGEM + NUMERO; nunca lê a view inteira.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_pedidos_item AS
SELECT 'PED'                                    AS origem,
       i.numped                                 AS numero,
       'WTH-PED-' || TO_CHAR(i.numped)          AS documento_codigo_erp,
       i.numseq                                 AS seq,
       i.codprod                                AS codprod,
       'WTH-PROD-' || TO_CHAR(i.codprod)        AS produto_codigo_erp,
       i.qt                                     AS quantidade,
       i.pvenda                                 AS valor_unitario,
       ROUND(i.qt * i.pvenda, 2)                AS valor_total
  FROM {{esquema}}.pcpedi i
  JOIN {{esquema}}.pcpedc c ON c.numped = i.numped
 WHERE TO_CHAR(c.codfilial) = '{{FILIAL}}'
UNION ALL
SELECT 'REQ',
       ri.numprerequisicao,
       'WTH-REQ-' || TO_CHAR(ri.numprerequisicao),
       ROW_NUMBER() OVER (PARTITION BY ri.numprerequisicao ORDER BY ri.codprod),
       ri.codprod,
       'WTH-PROD-' || TO_CHAR(ri.codprod),
       ri.qt,
       0,
       0
  FROM {{esquema}}.pcprereqmatconsumoi ri
  JOIN {{esquema}}.pcprereqmatconsumoc rc ON rc.numprerequisicao = ri.numprerequisicao
 WHERE TO_CHAR(rc.codfilial) = '{{FILIAL}}';


/* ---------------------------------------------------------------------
   11. WMS_CLT_PEDIDOS_SITUACAO
   "Foto" de pedidos e requisições JÁ ENVIADOS, para o conector perceber
   alteração e cancelamento sem ler todos os itens a cada ciclo:
   - CANCELADO = 1: DTCANCEL preenchida ou posição 'C' (pedido);
     situação 'C' (requisição — a confirmar com o cliente).
   - ASSINATURA_ITENS muda quando muda qualquer produto ou quantidade;
     aí o conector lê os itens e compara em detalhe.
   O conector SEMPRE filtra por ORIGEM + NUMERO (lista em acompanhamento).
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_pedidos_situacao AS
SELECT 'PED'                                    AS origem,
       c.numped                                 AS numero,
       'WTH-PED-' || TO_CHAR(c.numped)          AS codigo_erp,
       c.posicao                                AS posicao,
       c.localizacaopedido                      AS localizacaopedido,
       c.dtwms                                  AS dtwms,
       c.dtcancel                               AS dtcancel,
       CASE WHEN c.dtcancel IS NOT NULL OR c.posicao = 'C'
            THEN 1 ELSE 0 END                   AS cancelado,
       (SELECT COUNT(*)  FROM {{esquema}}.pcpedi i WHERE i.numped = c.numped) AS qtd_itens,
       (SELECT SUM(i.qt) FROM {{esquema}}.pcpedi i WHERE i.numped = c.numped) AS soma_quantidade,
       (SELECT SUM(ORA_HASH(TO_CHAR(i.codprod) || '|' || TO_CHAR(i.numseq) || '|' || TO_CHAR(i.qt)))
          FROM {{esquema}}.pcpedi i WHERE i.numped = c.numped)              AS assinatura_itens
  FROM {{esquema}}.pcpedc c
 WHERE TO_CHAR(c.codfilial) = '{{FILIAL}}'
UNION ALL
SELECT 'REQ',
       r.numprerequisicao,
       'WTH-REQ-' || TO_CHAR(r.numprerequisicao),
       r.situacao,
       CAST(NULL AS VARCHAR2(20)),
       CAST(NULL AS DATE),
       CAST(NULL AS DATE),
       CASE WHEN r.situacao = 'C' THEN 1 ELSE 0 END,
       (SELECT COUNT(*)  FROM {{esquema}}.pcprereqmatconsumoi i WHERE i.numprerequisicao = r.numprerequisicao),
       (SELECT SUM(i.qt) FROM {{esquema}}.pcprereqmatconsumoi i WHERE i.numprerequisicao = r.numprerequisicao),
       (SELECT SUM(ORA_HASH(TO_CHAR(i.codprod) || '|' || TO_CHAR(i.qt)))
          FROM {{esquema}}.pcprereqmatconsumoi i WHERE i.numprerequisicao = r.numprerequisicao)
  FROM {{esquema}}.pcprereqmatconsumoc r
 WHERE TO_CHAR(r.codfilial) = '{{FILIAL}}';


/* ---------------------------------------------------------------------
   12. WMS_CLT_ESTOQUE
   Saldo por produto na filial, para a conciliação diária com o WMS.
   QUANTIDADE = estoque gerencial (QTESTGER). A confirmar com o consultor:
   é este o campo que o cliente considera como saldo físico do depósito?
   O conector lê a view uma vez por dia, no horário da conciliação.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_estoque AS
SELECT e.codprod                                AS codprod,
       'WTH-PROD-' || TO_CHAR(e.codprod)        AS produto_codigo_erp,
       TRIM(p.descricao)                        AS descricao,
       NVL(e.qtestger, 0)                       AS quantidade,
       NVL(e.qtreserv, 0)                       AS reservada,
       NVL(e.qtbloqueada, 0)                    AS bloqueada
  FROM {{esquema}}.pcest e
  JOIN {{esquema}}.pcprodut p ON p.codprod = e.codprod
 WHERE TO_CHAR(e.codfilial) = '{{FILIAL}}'
   AND NVL(e.qtestger, 0) <> 0;


/* ---------------------------------------------------------------------
   13. WMS_CLT_NFSAIDA
   Nota fiscal de saída dos pedidos faturados, para a etiqueta e a expedição
   no WMS. SITUACAO sai do retorno da SEFAZ (SITUACAONFE) e do DTCANCEL:
     100, 150            AUTORIZADA
     101, 151, 155       CANCELADA (ou DTCANCEL preenchida)
     110, 301, 302, 303  DENEGADA
     demais              AGUARDANDO (o conector não envia)
   A confirmar com o consultor: SITUACAONFE, AMBIENTENFE e NUMVOLUME.
   O conector SEMPRE filtra por DATA_SAIDA (últimos dias) ou NUMERO_PEDIDO.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_nfsaida AS
SELECT 'WTH-NFS-' || TO_CHAR(n.numtransvenda)   AS codigo_erp,
       n.numtransvenda                          AS numtransvenda,
       'WTH-PED-' || TO_CHAR(n.numped)          AS pedido_codigo_erp,
       n.numped                                 AS numero_pedido,
       n.numnota                                AS numero_nota,
       TRIM(n.serie)                            AS serie,
       TRIM(n.chavenfe)                         AS chave_nfe,
       CASE WHEN n.dtcancel IS NOT NULL
              OR TO_CHAR(n.situacaonfe) IN ('101', '151', '155')        THEN 'CANCELADA'
            WHEN TO_CHAR(n.situacaonfe) IN ('100', '150')               THEN 'AUTORIZADA'
            WHEN TO_CHAR(n.situacaonfe) IN ('110', '301', '302', '303') THEN 'DENEGADA'
            ELSE 'AGUARDANDO' END               AS situacao,
       n.dtsaida                                AS data_saida,
       n.dtcancel                               AS data_cancelamento,
       TO_CHAR(n.protocolonfe)                  AS protocolo,
       CASE WHEN TO_CHAR(n.ambientenfe) IN ('H', '2')
            THEN '2' ELSE '1' END               AS ambiente,
       n.vltotal                                AS valor_total,
       n.vlfrete                                AS valor_frete,
       n.numvolume                              AS qtd_volumes,
       n.totpeso                                AS peso_bruto
  FROM {{esquema}}.pcnfsaid n
 WHERE TO_CHAR(n.codfilial) = '{{FILIAL}}'
   AND n.especie = 'NF'
   AND n.numped > 0;


/* ---------------------------------------------------------------------
   14. WMS_CLT_VERSAO
   Versão deste script e filial gravada nas views. O conector avisa quando o
   banco está com uma versão mais antiga do que a que ele pede.
   --------------------------------------------------------------------- */
CREATE OR REPLACE VIEW {{esquema}}.wms_clt_versao AS
SELECT '1.3'                                    AS versao,
       '{{FILIAL}}'                             AS filial
  FROM dual;


/* =====================================================================
   COMANDO QUE O CONECTOR VAI EXECUTAR (NÃO rodar manualmente)
   Registrado aqui para revisão do DBA, porque é a ÚNICA escrita no
   Winthor na Fase A. Roda só depois que o LogiTrack confirma que
   aceitou o pedido, um pedido por vez, com commit imediato:

   UPDATE {{esquema}}.pcpedc
      SET localizacaopedido = 'WMS',
          dtwms             = SYSDATE
    WHERE numped            = :numped
      AND localizacaopedido IS NULL
      AND posicao IN ('L', 'M')
      AND TO_CHAR(codfilial) = '{{FILIAL}}';

   - Se atualizar 0 linhas, o pedido mudou de posição no meio do caminho:
     o conector relê a situação e decide (normalmente, cancelar no WMS).
   - Repetir o comando é seguro (só grava quando ainda está vazio).
   - O usuário do conector precisa de UPDATE em PCPEDC (o usuário atual
     já tem, segundo o combinado).
   ===================================================================== */


/* =====================================================================
   ROLLBACK — remove apenas as views criadas por este script
   =====================================================================
DROP VIEW {{esquema}}.wms_clt_versao;
DROP VIEW {{esquema}}.wms_clt_nfsaida;
DROP VIEW {{esquema}}.wms_clt_estoque;
DROP VIEW {{esquema}}.wms_clt_pedidos_situacao;
DROP VIEW {{esquema}}.wms_clt_pedidos_item;
DROP VIEW {{esquema}}.wms_clt_pedidos;
DROP VIEW {{esquema}}.wms_clt_pedidos_todos;
DROP VIEW {{esquema}}.wms_clt_nfent_item;
DROP VIEW {{esquema}}.wms_clt_nfent;
DROP VIEW {{esquema}}.wms_clt_embalagens;
DROP VIEW {{esquema}}.wms_clt_produtos;
DROP VIEW {{esquema}}.wms_clt_parceiros;
DROP VIEW {{esquema}}.wms_clt_grupos;
DROP VIEW {{esquema}}.wms_clt_rotas;
DROP VIEW {{esquema}}.wms_clt_tipos_movimento;
*/
