/* =====================================================================
   05 — Conferência de embalagens (somente leitura)
   Schema {{ESQUEMA}}, filial {{FILIAL}}. Rodar no DBeaver com Alt+X (script inteiro).

   Contexto: quando quase nenhum produto vai com caixa master, a view
   WMS_CLT_EMBALAGENS deixa a master de fora quando:
     (a) não tem código de barras próprio (CODAUXILIAR2 vazio/0), ou
     (b) usa o MESMO código de barras da unidade (vale a de venda).
   Estas consultas medem cada caso para decidirmos a regra.
   ===================================================================== */

-- 1. Visão geral: produtos ativos x caixa master no cadastro
SELECT COUNT(*)                                                          AS produtos_ativos,
       SUM(CASE WHEN NVL(p.qtunitcx, 0) > 1 THEN 1 ELSE 0 END)           AS com_qtd_master_maior_1,
       SUM(CASE WHEN NVL(p.qtunitcx, 0) > 1
                 AND NVL(TRIM(TO_CHAR(p.codauxiliar2)), '0') = '0'
                THEN 1 ELSE 0 END)                                       AS master_sem_codigo_barras,      -- caso (a)
       SUM(CASE WHEN NVL(p.qtunitcx, 0) > 1
                 AND NVL(TRIM(TO_CHAR(p.codauxiliar2)), '0') <> '0'
                 AND TRIM(TO_CHAR(p.codauxiliar2)) = TRIM(TO_CHAR(p.codauxiliar))
                THEN 1 ELSE 0 END)                                       AS master_mesmo_codigo_da_unidade, -- caso (b)
       SUM(CASE WHEN NVL(p.qtunitcx, 0) > 1
                 AND NVL(TRIM(TO_CHAR(p.codauxiliar2)), '0') <> '0'
                 AND TRIM(TO_CHAR(p.codauxiliar2)) <> NVL(TRIM(TO_CHAR(p.codauxiliar)), '-')
                THEN 1 ELSE 0 END)                                       AS master_enviada
  FROM {{esquema}}.pcprodut p
 WHERE p.dtexclusao IS NULL;

-- 2. O que a view está entregando, por origem
SELECT origem,
       COUNT(*)                                        AS embalagens,
       SUM(CASE WHEN ean_origem = 'CODPROD' THEN 1 ELSE 0 END) AS sem_ean_usando_codprod,
       SUM(CASE WHEN fator_valido = 0 THEN 1 ELSE 0 END)       AS fator_fracionado_ou_zero
  FROM {{esquema}}.wms_clt_embalagens
 GROUP BY origem
 ORDER BY origem;

-- 3. PCEMBALAGEM da filial {{FILIAL}}: quantas existem e quantas ficam de fora por falta de código de barras
SELECT COUNT(*)                                                                    AS linhas_pcembalagem_filial_1,
       SUM(CASE WHEN NVL(TRIM(TO_CHAR(e.codauxiliar)), '0') = '0' THEN 1 ELSE 0 END) AS sem_codigo_barras
  FROM {{esquema}}.pcembalagem e
 WHERE TO_CHAR(e.codfilial) = '{{FILIAL}}';

-- 4. Fatores fracionados que irão para o WMS (dependem da migração do fator decimal)
SELECT origem, embalagem, fator, COUNT(*) AS produtos
  FROM {{esquema}}.wms_clt_embalagens
 WHERE fator <> TRUNC(fator) OR fator < 1
 GROUP BY origem, embalagem, fator
 ORDER BY produtos DESC
 FETCH FIRST 30 ROWS ONLY;

-- 5. Amostra de 20 produtos com master no cadastro que NÃO foi enviada (para olhar no Winthor)
SELECT p.codprod, p.descricao, p.unidade, p.codauxiliar,
       p.unidademaster, p.qtunitcx, p.codauxiliar2
  FROM {{esquema}}.pcprodut p
 WHERE p.dtexclusao IS NULL
   AND NVL(p.qtunitcx, 0) > 1
   AND (NVL(TRIM(TO_CHAR(p.codauxiliar2)), '0') = '0'
        OR TRIM(TO_CHAR(p.codauxiliar2)) = TRIM(TO_CHAR(p.codauxiliar)))
 FETCH FIRST 20 ROWS ONLY;
