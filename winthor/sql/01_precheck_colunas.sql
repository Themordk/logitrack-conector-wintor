/* =====================================================================
   CORE LogiTrack x Winthor — Fase A — Etapa E1
   01_precheck_colunas.sql

   OBJETIVO
   Confere, ANTES de criar as views, se todas as tabelas e colunas do
   Winthor usadas pelas views WMS_CLT_* existem neste banco.

   COMO USAR                                              (versão 1.1)
   1. Conecte no Oracle com o usuário que vai rodar o conector.
   2. Rode o PASSO 0: confirma que o usuário enxerga as tabelas do
      schema {{ESQUEMA}} (dono das tabelas do Winthor deste cliente).
   3. Rode o PASSO 1. Resultado esperado: ZERO linhas.

   DICA: no SQL Developer, use "Executar Script" (F5) para ver o
   resultado de todos os passos; "Executar Instrução" (Ctrl+Enter)
   mostra só o comando onde está o cursor.
      Cada linha retornada = uma coluna que não existe e precisa ser
      ajustada no script 02 antes de aplicar.

   É somente leitura: não altera nada no banco.
   ===================================================================== */


/* ---------------------------------------------------------------------
   PASSO 0 — Onde estão as tabelas do Winthor?
   --------------------------------------------------------------------- */

-- 0.1 Usuário conectado e schema padrão da sessão
SELECT USER                                   AS usuario_conectado,
       SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_atual
  FROM dual;

-- 0.2 As tabelas principais aparecem com dono {{ESQUEMA}}?
--     Se esta consulta voltar VAZIA, o usuário conectado não tem
--     permissão de leitura nessas tabelas: peça ao DBA os GRANTs.
SELECT 'TABELA'   AS tipo, owner AS dono, table_name AS nome
  FROM all_tables
 WHERE table_name IN ('PCPEDC', 'PCPRODUT', 'PCCLIENT', 'PCMOV')
UNION ALL
SELECT 'SINONIMO', owner || ' -> ' || table_owner, synonym_name
  FROM all_synonyms
 WHERE synonym_name IN ('PCPEDC', 'PCPRODUT', 'PCCLIENT', 'PCMOV')
 ORDER BY 1, 2, 3;

-- 0.3 Onde estão as views antigas WMS_* (só para referência)
SELECT owner, view_name
  FROM all_views
 WHERE view_name LIKE 'WMS\_%' ESCAPE '\'
 ORDER BY owner, view_name;


/* ---------------------------------------------------------------------
   PASSO 1 — Todas as colunas usadas pelas views existem?
   --------------------------------------------------------------------- */
WITH esperado (tabela, coluna) AS (
            SELECT 'PCPEDC','NUMPED'              FROM DUAL
  UNION ALL SELECT 'PCPEDC','CODFILIAL'           FROM DUAL
  UNION ALL SELECT 'PCPEDC','CODCLI'              FROM DUAL
  UNION ALL SELECT 'PCPEDC','CODUSUR'             FROM DUAL
  UNION ALL SELECT 'PCPEDC','NUMCAR'              FROM DUAL
  UNION ALL SELECT 'PCPEDC','ORIGEMPED'           FROM DUAL
  UNION ALL SELECT 'PCPEDC','DTEMISSAOMAPA'       FROM DUAL
  UNION ALL SELECT 'PCPEDC','DATA'                FROM DUAL
  UNION ALL SELECT 'PCPEDC','VLTOTAL'             FROM DUAL
  UNION ALL SELECT 'PCPEDC','CODENDENTCLI'        FROM DUAL
  UNION ALL SELECT 'PCPEDC','CODPRACA'            FROM DUAL
  UNION ALL SELECT 'PCPEDC','POSICAO'             FROM DUAL
  UNION ALL SELECT 'PCPEDC','LOCALIZACAOPEDIDO'   FROM DUAL
  UNION ALL SELECT 'PCPEDC','DTWMS'               FROM DUAL
  UNION ALL SELECT 'PCPEDC','DTCANCEL'            FROM DUAL
  UNION ALL SELECT 'PCPEDC','TIPOVENDA'           FROM DUAL
  UNION ALL SELECT 'PCPEDC','CONDVENDA'           FROM DUAL
  UNION ALL SELECT 'PCPEDI','NUMPED'              FROM DUAL
  UNION ALL SELECT 'PCPEDI','NUMSEQ'              FROM DUAL
  UNION ALL SELECT 'PCEST','CODFILIAL'            FROM DUAL
  UNION ALL SELECT 'PCEST','CODPROD'              FROM DUAL
  UNION ALL SELECT 'PCEST','QTESTGER'             FROM DUAL
  UNION ALL SELECT 'PCEST','QTRESERV'             FROM DUAL
  UNION ALL SELECT 'PCEST','QTBLOQUEADA'          FROM DUAL
  UNION ALL SELECT 'PCNFSAID','NUMTRANSVENDA'     FROM DUAL
  UNION ALL SELECT 'PCNFSAID','CODFILIAL'         FROM DUAL
  UNION ALL SELECT 'PCNFSAID','NUMPED'            FROM DUAL
  UNION ALL SELECT 'PCNFSAID','NUMNOTA'           FROM DUAL
  UNION ALL SELECT 'PCNFSAID','SERIE'             FROM DUAL
  UNION ALL SELECT 'PCNFSAID','ESPECIE'           FROM DUAL
  UNION ALL SELECT 'PCNFSAID','CHAVENFE'          FROM DUAL
  UNION ALL SELECT 'PCNFSAID','SITUACAONFE'       FROM DUAL
  UNION ALL SELECT 'PCNFSAID','PROTOCOLONFE'      FROM DUAL
  UNION ALL SELECT 'PCNFSAID','AMBIENTENFE'       FROM DUAL
  UNION ALL SELECT 'PCNFSAID','DTSAIDA'           FROM DUAL
  UNION ALL SELECT 'PCNFSAID','DTCANCEL'          FROM DUAL
  UNION ALL SELECT 'PCNFSAID','VLTOTAL'           FROM DUAL
  UNION ALL SELECT 'PCNFSAID','VLFRETE'           FROM DUAL
  UNION ALL SELECT 'PCNFSAID','NUMVOLUME'         FROM DUAL
  UNION ALL SELECT 'PCNFSAID','TOTPESO'           FROM DUAL
  UNION ALL SELECT 'PCPEDI','CODPROD'             FROM DUAL
  UNION ALL SELECT 'PCPEDI','QT'                  FROM DUAL
  UNION ALL SELECT 'PCPEDI','PVENDA'              FROM DUAL
  UNION ALL SELECT 'PCPEDI','CODAUXILIAR'         FROM DUAL
  UNION ALL SELECT 'PCCLIENTENDENT','CODENDENTCLI' FROM DUAL
  UNION ALL SELECT 'PCCLIENTENDENT','CODPRACAENT' FROM DUAL
  UNION ALL SELECT 'PCPRACA','CODPRACA'           FROM DUAL
  UNION ALL SELECT 'PCPRACA','PRACA'              FROM DUAL
  UNION ALL SELECT 'PCPRACA','ROTA'               FROM DUAL
  UNION ALL SELECT 'PCROTAEXP','CODROTA'          FROM DUAL
  UNION ALL SELECT 'PCROTAEXP','DESCRICAO'        FROM DUAL
  UNION ALL SELECT 'PCCARREG','NUMCAR'            FROM DUAL
  UNION ALL SELECT 'PCCARREG','CODVEICULO'        FROM DUAL
  UNION ALL SELECT 'PCVEICUL','CODVEICULO'        FROM DUAL
  UNION ALL SELECT 'PCVEICUL','DESCRICAO'         FROM DUAL
  UNION ALL SELECT 'PCVEICUL','PLACA'             FROM DUAL
  UNION ALL SELECT 'PCUSUARI','CODUSUR'           FROM DUAL
  UNION ALL SELECT 'PCUSUARI','NOME'              FROM DUAL
  UNION ALL SELECT 'PCEMPR','MATRICULA'           FROM DUAL
  UNION ALL SELECT 'PCEMPR','NOME'                FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOC','NUMPREREQUISICAO' FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOC','DATA'      FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOC','CODFUNCREQ' FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOC','CODFILIAL' FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOC','SITUACAO'  FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOI','NUMPREREQUISICAO' FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOI','CODPROD'   FROM DUAL
  UNION ALL SELECT 'PCPREREQMATCONSUMOI','QT'        FROM DUAL
  UNION ALL SELECT 'PCNFENT','NUMTRANSENT'        FROM DUAL
  UNION ALL SELECT 'PCNFENT','NUMNOTA'            FROM DUAL
  UNION ALL SELECT 'PCNFENT','SERIE'              FROM DUAL
  UNION ALL SELECT 'PCNFENT','CHAVENFE'           FROM DUAL
  UNION ALL SELECT 'PCNFENT','ESPECIE'            FROM DUAL
  UNION ALL SELECT 'PCNFENT','DTEMISSAO'          FROM DUAL
  UNION ALL SELECT 'PCNFENT','DTENT'              FROM DUAL
  UNION ALL SELECT 'PCNFENT','CODFORNEC'          FROM DUAL
  UNION ALL SELECT 'PCNFENT','VLTOTAL'            FROM DUAL
  UNION ALL SELECT 'PCNFENT','CODFILIAL'          FROM DUAL
  UNION ALL SELECT 'PCMOV','NUMTRANSENT'          FROM DUAL
  UNION ALL SELECT 'PCMOV','NUMNOTA'              FROM DUAL
  UNION ALL SELECT 'PCMOV','CODOPER'              FROM DUAL
  UNION ALL SELECT 'PCMOV','CODPROD'              FROM DUAL
  UNION ALL SELECT 'PCMOV','QT'                   FROM DUAL
  UNION ALL SELECT 'PCMOV','PUNIT'                FROM DUAL
  UNION ALL SELECT 'PCMOV','UNIDADE'              FROM DUAL
  UNION ALL SELECT 'PCMOV','CODFILIAL'            FROM DUAL
  UNION ALL SELECT 'PCMOV','DTCANCEL'             FROM DUAL
  UNION ALL SELECT 'PCPRODUT','CODPROD'           FROM DUAL
  UNION ALL SELECT 'PCPRODUT','DESCRICAO'         FROM DUAL
  UNION ALL SELECT 'PCPRODUT','CODMARCA'          FROM DUAL
  UNION ALL SELECT 'PCPRODUT','CODFAB'            FROM DUAL
  UNION ALL SELECT 'PCPRODUT','CODEPTO'           FROM DUAL
  UNION ALL SELECT 'PCPRODUT','CODFORNEC'         FROM DUAL
  UNION ALL SELECT 'PCPRODUT','OBS2'              FROM DUAL
  UNION ALL SELECT 'PCPRODUT','DTEXCLUSAO'        FROM DUAL
  UNION ALL SELECT 'PCPRODUT','NBM'               FROM DUAL
  UNION ALL SELECT 'PCPRODUT','PESOBRUTO'         FROM DUAL
  UNION ALL SELECT 'PCPRODUT','PESOLIQ'           FROM DUAL
  UNION ALL SELECT 'PCPRODUT','UNIDADE'           FROM DUAL
  UNION ALL SELECT 'PCPRODUT','EMBALAGEM'         FROM DUAL
  UNION ALL SELECT 'PCPRODUT','QTUNIT'            FROM DUAL
  UNION ALL SELECT 'PCPRODUT','CODAUXILIAR'       FROM DUAL
  UNION ALL SELECT 'PCPRODUT','CODAUXILIAR2'      FROM DUAL
  UNION ALL SELECT 'PCPRODUT','UNIDADEMASTER'     FROM DUAL
  UNION ALL SELECT 'PCPRODUT','EMBALAGEMMASTER'   FROM DUAL
  UNION ALL SELECT 'PCPRODUT','QTUNITCX'          FROM DUAL
  UNION ALL SELECT 'PCEMBALAGEM','CODPROD'        FROM DUAL
  UNION ALL SELECT 'PCEMBALAGEM','CODFILIAL'      FROM DUAL
  UNION ALL SELECT 'PCEMBALAGEM','CODAUXILIAR'    FROM DUAL
  UNION ALL SELECT 'PCEMBALAGEM','UNIDADE'        FROM DUAL
  UNION ALL SELECT 'PCEMBALAGEM','EMBALAGEM'      FROM DUAL
  UNION ALL SELECT 'PCEMBALAGEM','QTUNIT'         FROM DUAL
  UNION ALL SELECT 'PCMARCA','CODMARCA'           FROM DUAL
  UNION ALL SELECT 'PCMARCA','MARCA'              FROM DUAL
  UNION ALL SELECT 'PCDEPTO','CODEPTO'            FROM DUAL
  UNION ALL SELECT 'PCDEPTO','DESCRICAO'          FROM DUAL
  UNION ALL SELECT 'PCFORNEC','CODFORNEC'         FROM DUAL
  UNION ALL SELECT 'PCFORNEC','FORNECEDOR'        FROM DUAL
  UNION ALL SELECT 'PCFORNEC','FANTASIA'          FROM DUAL
  UNION ALL SELECT 'PCFORNEC','TIPOPESSOA'        FROM DUAL
  UNION ALL SELECT 'PCFORNEC','CGC'               FROM DUAL
  UNION ALL SELECT 'PCFORNEC','ENDER'             FROM DUAL
  UNION ALL SELECT 'PCFORNEC','BAIRRO'            FROM DUAL
  UNION ALL SELECT 'PCFORNEC','CODMUNICIPIO'      FROM DUAL
  UNION ALL SELECT 'PCFORNEC','CEP'               FROM DUAL
  UNION ALL SELECT 'PCFORNEC','COMPLEMENTOEND'    FROM DUAL
  UNION ALL SELECT 'PCFORNEC','DTEXCLUSAO'        FROM DUAL
  UNION ALL SELECT 'PCCLIENT','CODCLI'            FROM DUAL
  UNION ALL SELECT 'PCCLIENT','CLIENTE'           FROM DUAL
  UNION ALL SELECT 'PCCLIENT','FANTASIA'          FROM DUAL
  UNION ALL SELECT 'PCCLIENT','TIPOFJ'            FROM DUAL
  UNION ALL SELECT 'PCCLIENT','CGCENT'            FROM DUAL
  UNION ALL SELECT 'PCCLIENT','ENDERENT'          FROM DUAL
  UNION ALL SELECT 'PCCLIENT','NUMEROENT'         FROM DUAL
  UNION ALL SELECT 'PCCLIENT','COMPLEMENTOENT'    FROM DUAL
  UNION ALL SELECT 'PCCLIENT','BAIRROENT'         FROM DUAL
  UNION ALL SELECT 'PCCLIENT','MUNICENT'          FROM DUAL
  UNION ALL SELECT 'PCCLIENT','ESTENT'            FROM DUAL
  UNION ALL SELECT 'PCCLIENT','CEPENT'            FROM DUAL
  UNION ALL SELECT 'PCCLIENT','CODMUNICIPIO'      FROM DUAL
  UNION ALL SELECT 'PCCLIENT','CODPRACA'          FROM DUAL
  UNION ALL SELECT 'PCCLIENT','DTEXCLUSAO'        FROM DUAL
  UNION ALL SELECT 'PCCIDADE','CODIBGE'           FROM DUAL
  UNION ALL SELECT 'PCCIDADE','NOMECIDADE'        FROM DUAL
  UNION ALL SELECT 'PCCIDADE','UF'                FROM DUAL
  UNION ALL SELECT 'PCFILIAL','CODIGO'            FROM DUAL
  UNION ALL SELECT 'PCFILIAL','RAZAOSOCIAL'       FROM DUAL
  UNION ALL SELECT 'PCFILIAL','FANTASIA'          FROM DUAL
  UNION ALL SELECT 'PCFILIAL','CGC'               FROM DUAL
  UNION ALL SELECT 'PCFILIAL','ENDERECO'          FROM DUAL
  UNION ALL SELECT 'PCFILIAL','NUMERO'            FROM DUAL
  UNION ALL SELECT 'PCFILIAL','BAIRRO'            FROM DUAL
  UNION ALL SELECT 'PCFILIAL','CEP'               FROM DUAL
  UNION ALL SELECT 'PCFILIAL','CODMUN'            FROM DUAL
),
dono AS (
    SELECT '{{ESQUEMA}}' AS owner FROM dual            -- <<< SCHEMA do Winthor
)
SELECT d.owner AS schema_verificado,
       e.tabela,
       e.coluna,
       CASE WHEN NOT EXISTS (SELECT 1 FROM all_tables t
                              WHERE t.owner = d.owner
                                AND t.table_name = e.tabela)
            THEN 'TABELA NAO ENCONTRADA'
            ELSE 'COLUNA NAO ENCONTRADA'
       END AS problema
  FROM esperado e
 CROSS JOIN dono d
 WHERE NOT EXISTS (SELECT 1
                     FROM all_tab_columns c
                    WHERE c.owner       = d.owner
                      AND c.table_name  = e.tabela
                      AND c.column_name = e.coluna)
 ORDER BY e.tabela, e.coluna;

/* ---------------------------------------------------------------------
   PASSO 2 — Tipos de dados que mudam a forma de comparar nas views.
   Rode e confira: se CODFILIAL for NUMBER em vez de VARCHAR2, avise —
   as views comparam com o texto '2' (funciona nos dois casos, mas o
   ideal é usar o tipo nativo para aproveitar os índices).
   --------------------------------------------------------------------- */
SELECT owner, table_name, column_name, data_type, data_length, data_precision, data_scale
  FROM all_tab_columns
 WHERE owner = '{{ESQUEMA}}'                                         -- <<< SCHEMA do Winthor
   AND (table_name, column_name) IN (
        ('PCPEDC','CODFILIAL'), ('PCMOV','CODFILIAL'), ('PCNFENT','CODFILIAL'),
        ('PCEMBALAGEM','CODFILIAL'), ('PCPREREQMATCONSUMOC','CODFILIAL'),
        ('PCPRODUT','CODAUXILIAR'), ('PCPRODUT','CODAUXILIAR2'),
        ('PCEMBALAGEM','CODAUXILIAR'), ('PCPRODUT','QTUNIT'), ('PCPRODUT','QTUNITCX'),
        ('PCPEDC','LOCALIZACAOPEDIDO'), ('PCPEDC','DTWMS'))
 ORDER BY table_name, column_name;
