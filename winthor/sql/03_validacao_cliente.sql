/* =====================================================================
   CORE LogiTrack x Winthor — Fase A — Etapa E1
   03_validacao_cliente.sql

   OBJETIVO
   Depois de criar as views (02), este script responde três perguntas
   para validar com o cliente:
     A. Quanto volume vamos integrar?          (dimensiona carga e servidor)
     B. O que vai dar erro no LogiTrack?       (lista de saneamento de cadastro)
     C. Os dados estão certos?                 (amostras para o cliente conferir)

   É somente leitura. Cada bloco pode ser rodado separado.
   Leva poucos segundos a alguns minutos (as contagens de NF e pedido
   leem 30 dias de histórico); rode fora do horário de pico.
   ===================================================================== */


/* =====================================================================
   A. VOLUMES
   ===================================================================== */

-- A1. Registros por view (cadastros completos; movimentos = pendentes hoje)
SELECT 'Tipos de movimento'   AS item, COUNT(*) AS total FROM {{esquema}}.wms_clt_tipos_movimento
UNION ALL SELECT 'Rotas',                COUNT(*) FROM {{esquema}}.wms_clt_rotas
UNION ALL SELECT 'Grupos',               COUNT(*) FROM {{esquema}}.wms_clt_grupos
UNION ALL SELECT 'Parceiros - fornecedores ativos', COUNT(*) FROM {{esquema}}.wms_clt_parceiros WHERE origem = 'FORN' AND ativo = 1
UNION ALL SELECT 'Parceiros - clientes ativos',     COUNT(*) FROM {{esquema}}.wms_clt_parceiros WHERE origem = 'CLI'  AND ativo = 1
UNION ALL SELECT 'Parceiros - inativos (90 dias)',  COUNT(*) FROM {{esquema}}.wms_clt_parceiros WHERE ativo = 0
UNION ALL SELECT 'Produtos ativos',      COUNT(*) FROM {{esquema}}.wms_clt_produtos  WHERE ativo = 1
UNION ALL SELECT 'Produtos inativos',    COUNT(*) FROM {{esquema}}.wms_clt_produtos  WHERE ativo = 0
UNION ALL SELECT 'Embalagens',           COUNT(*) FROM {{esquema}}.wms_clt_embalagens
UNION ALL SELECT 'Pedidos pendentes de envio',     COUNT(*) FROM {{esquema}}.wms_clt_pedidos WHERE origem = 'PED'
UNION ALL SELECT 'Requisições pendentes de envio', COUNT(*) FROM {{esquema}}.wms_clt_pedidos WHERE origem = 'REQ';

-- A2. Embalagens por origem (confirma que PCPRODUT é a fonte principal)
SELECT origem, ean_origem, COUNT(*) AS total
  FROM {{esquema}}.wms_clt_embalagens
 GROUP BY origem, ean_origem
 ORDER BY origem, ean_origem;

-- A3. Pedidos de venda por dia nos últimos 30 dias (mesmos filtros da view,
--     sem o filtro de LOCALIZACAOPEDIDO, para medir o volume real)
SELECT dia,
       COUNT(*)  AS pedidos,
       SUM(qtd)  AS linhas_de_item
  FROM (SELECT TRUNC(COALESCE(c.dtemissaomapa, c.data)) AS dia,
               (SELECT COUNT(*) FROM {{esquema}}.pcpedi i WHERE i.numped = c.numped) AS qtd
          FROM {{esquema}}.pcpedc c
         WHERE TO_CHAR(c.codfilial) = '{{FILIAL}}'
           AND c.tipovenda = 'VV'
           AND c.condvenda = 10
           AND COALESCE(c.dtemissaomapa, c.data) >= TRUNC(SYSDATE) - 30)
 GROUP BY dia
 ORDER BY dia DESC;

-- A4. Itens por pedido (médio, percentil 95 e máximo) nos últimos 30 dias
SELECT ROUND(AVG(qtd), 1)                                   AS media_itens,
       PERCENTILE_DISC(0.95) WITHIN GROUP (ORDER BY qtd)    AS p95_itens,
       MAX(qtd)                                             AS max_itens
  FROM (SELECT c.numped, (SELECT COUNT(*) FROM {{esquema}}.pcpedi i WHERE i.numped = c.numped) AS qtd
          FROM {{esquema}}.pcpedc c
         WHERE TO_CHAR(c.codfilial) = '{{FILIAL}}'
           AND c.tipovenda = 'VV'
           AND c.condvenda = 10
           AND COALESCE(c.dtemissaomapa, c.data) >= TRUNC(SYSDATE) - 30);

-- A5. NFs de entrada por dia e por operação nos últimos 30 dias
SELECT TRUNC(data_entrada) AS dia, codoper, COUNT(*) AS nfs, SUM(qtd_itens) AS itens
  FROM {{esquema}}.wms_clt_nfent
 WHERE data_entrada >= TRUNC(SYSDATE) - 30
   AND cancelada = 0
 GROUP BY TRUNC(data_entrada), codoper
 ORDER BY dia DESC, codoper;


/* =====================================================================
   B. O QUE VAI DAR ERRO NO LOGITRACK (saneamento de cadastro)
   Cada consulta lista os registros a corrigir no Winthor.
   Resultado ideal: zero linhas.
   ===================================================================== */

-- B1. Parceiros ativos sem CPF/CNPJ ou com tamanho inválido
--     (CPF = 11 dígitos, CNPJ = 14). O LogiTrack usa o documento como
--     chave do parceiro; sem ele, cria uma chave técnica e perde a
--     unificação cliente/fornecedor.
SELECT origem, codigo_erp, razao_social, cnpj_cpf, LENGTH(cnpj_cpf) AS digitos
  FROM {{esquema}}.wms_clt_parceiros
 WHERE ativo = 1
   AND (cnpj_cpf IS NULL OR LENGTH(cnpj_cpf) NOT IN (11, 14))
 ORDER BY origem, codigo_erp;

-- B2. Parceiros ativos sem endereço, bairro, cidade ou UF
--     (o LogiTrack grava 'N/A', mas o cadastro fica ruim)
SELECT origem, codigo_erp, razao_social, endereco, bairro, cidade, uf
  FROM {{esquema}}.wms_clt_parceiros
 WHERE ativo = 1
   AND (endereco IS NULL OR bairro IS NULL OR cidade IS NULL OR uf IS NULL OR LENGTH(uf) <> 2)
 ORDER BY origem, codigo_erp;

-- B3. Mesmo CPF/CNPJ em mais de um código ativo.
--     NÃO é erro: o LogiTrack junta tudo num parceiro só (ex.: cliente que
--     também é fornecedor). Serve para o cliente confirmar que é esperado.
SELECT cnpj_cpf, COUNT(*) AS codigos, LISTAGG(codigo_erp, ', ') WITHIN GROUP (ORDER BY codigo_erp) AS lista
  FROM {{esquema}}.wms_clt_parceiros
 WHERE ativo = 1 AND cnpj_cpf IS NOT NULL
 GROUP BY cnpj_cpf
HAVING COUNT(*) > 1
 ORDER BY codigos DESC;

-- B4. Produtos ativos sem fornecedor válido (o LogiTrack recusa)
SELECT codigo_erp, descricao, codfornec, fornecedor_ativo
  FROM {{esquema}}.wms_clt_produtos
 WHERE ativo = 1
   AND fornecedor_ativo = 0
 ORDER BY codprod;

-- B5. Produtos ativos sem descrição ou sem grupo
SELECT codigo_erp, descricao, codepto
  FROM {{esquema}}.wms_clt_produtos
 WHERE ativo = 1
   AND (descricao IS NULL OR codepto IS NULL)
 ORDER BY codprod;

-- B6. Embalagens com fator não inteiro ou menor que 1 (ex.: KG 0,5).
--     O LogiTrack só aceita fator inteiro: decidir regra com o cliente.
SELECT e.produto_codigo_erp, p.descricao, e.origem, e.ean, e.embalagem, e.fator
  FROM {{esquema}}.wms_clt_embalagens e
  JOIN {{esquema}}.wms_clt_produtos  p ON p.codprod = e.codprod
 WHERE p.ativo = 1
   AND e.fator_valido = 0
 ORDER BY e.codprod;

-- B7. Produtos ativos SEM embalagem de fator 1 (unidade básica).
--     Pedidos e NFs vêm em unidade; sem fator 1 o operador não tem
--     código de barras da unidade para bipar na separação fracionada.
SELECT p.codigo_erp, p.descricao, p.unidade_venda,
       (SELECT LISTAGG(e.embalagem || ' x' || e.fator, ', ') WITHIN GROUP (ORDER BY e.fator)
          FROM {{esquema}}.wms_clt_embalagens e WHERE e.codprod = p.codprod) AS embalagens
  FROM {{esquema}}.wms_clt_produtos p
 WHERE p.ativo = 1
   AND NOT EXISTS (SELECT 1 FROM {{esquema}}.wms_clt_embalagens e
                    WHERE e.codprod = p.codprod AND e.fator = 1)
 ORDER BY p.codprod;

-- B8. Mesmo código de barras em produtos diferentes (bipar um produto
--     identificaria o outro no armazém). Precisa ser corrigido.
SELECT ean, COUNT(DISTINCT codprod) AS produtos,
       LISTAGG(produto_codigo_erp, ', ') WITHIN GROUP (ORDER BY codprod) AS lista
  FROM {{esquema}}.wms_clt_embalagens
 WHERE ean_origem = 'EAN'
 GROUP BY ean
HAVING COUNT(DISTINCT codprod) > 1
 ORDER BY produtos DESC;

-- B9. Pedidos/requisições pendentes cujo cliente não está na lista de
--     parceiros ativos (cliente excluído com pedido aberto)
SELECT pe.origem, pe.codigo_erp, pe.parceiro_codigo_erp
  FROM {{esquema}}.wms_clt_pedidos pe
 WHERE NOT EXISTS (SELECT 1 FROM {{esquema}}.wms_clt_parceiros pa
                    WHERE pa.codigo_erp = pe.parceiro_codigo_erp AND pa.ativo = 1);

-- B10. Itens de pedidos pendentes com produto inexistente ou inativo
SELECT it.origem, it.documento_codigo_erp, it.produto_codigo_erp, pr.ativo
  FROM {{esquema}}.wms_clt_pedidos pe
  JOIN {{esquema}}.wms_clt_pedidos_item it ON it.origem = pe.origem AND it.numero = pe.numero
  LEFT JOIN {{esquema}}.wms_clt_produtos pr ON pr.codprod = it.codprod
 WHERE pr.codprod IS NULL OR pr.ativo = 0;

-- B11. Pedidos pendentes sem itens ou sem rota
SELECT origem, codigo_erp, qtd_itens, rota_codigo_erp
  FROM {{esquema}}.wms_clt_pedidos
 WHERE qtd_itens = 0
    OR (origem = 'PED' AND rota_codigo_erp IS NULL);

-- B12. NFs dos últimos 30 dias com operações misturadas, sem item ativo
--      ou com parceiro fora da lista
SELECT n.codigo_erp, n.numero_nota, n.codoper, n.qtd_codoper, n.qtd_itens,
       n.parceiro_codigo_erp,
       CASE WHEN pa.codigo_erp IS NULL THEN 'PARCEIRO AUSENTE' END AS problema_parceiro
  FROM {{esquema}}.wms_clt_nfent n
  LEFT JOIN {{esquema}}.wms_clt_parceiros pa ON pa.codigo_erp = n.parceiro_codigo_erp
 WHERE n.data_entrada >= TRUNC(SYSDATE) - 30
   AND n.cancelada = 0
   AND (n.qtd_codoper > 1 OR n.qtd_itens = 0 OR pa.codigo_erp IS NULL);

-- B13. Códigos ERP duplicados (deve ser sempre zero — se aparecer, é
--      erro na view e precisa ser corrigido antes do conector)
SELECT 'parceiros' AS view_nome, codigo_erp, COUNT(*) FROM {{esquema}}.wms_clt_parceiros  GROUP BY codigo_erp HAVING COUNT(*) > 1
UNION ALL
SELECT 'produtos',   codigo_erp, COUNT(*) FROM {{esquema}}.wms_clt_produtos   GROUP BY codigo_erp HAVING COUNT(*) > 1
UNION ALL
SELECT 'embalagens', codigo_erp, COUNT(*) FROM {{esquema}}.wms_clt_embalagens GROUP BY codigo_erp HAVING COUNT(*) > 1
UNION ALL
SELECT 'pedidos',    codigo_erp, COUNT(*) FROM {{esquema}}.wms_clt_pedidos    GROUP BY codigo_erp HAVING COUNT(*) > 1;


/* =====================================================================
   C. AMOSTRAS PARA O CLIENTE CONFERIR
   Mostre ao cliente e pergunte: "estes dados batem com o que você vê
   no Winthor?" — principalmente cidade/UF, rota, embalagens e vendedor.
   ===================================================================== */

-- C1. 10 clientes ativos
SELECT * FROM {{esquema}}.wms_clt_parceiros WHERE origem = 'CLI' AND ativo = 1 AND ROWNUM <= 10;

-- C2. 10 produtos ativos e todas as embalagens deles
SELECT p.codigo_erp, p.descricao, p.marca, p.unidade_venda,
       e.origem, e.ean, e.ean_origem, e.embalagem, e.fator, e.fator_valido
  FROM (SELECT * FROM {{esquema}}.wms_clt_produtos WHERE ativo = 1 AND ROWNUM <= 10) p
  LEFT JOIN {{esquema}}.wms_clt_embalagens e ON e.codprod = p.codprod
 ORDER BY p.codprod, e.fator;

-- C3. 5 pedidos pendentes com os itens
SELECT pe.codigo_erp, pe.data_emissao, pe.parceiro_codigo_erp, pe.rota_codigo_erp,
       pe.numcar, pe.placa, pe.vendedor, pe.valor_pedido,
       it.seq, it.produto_codigo_erp, it.quantidade, it.valor_unitario
  FROM (SELECT * FROM {{esquema}}.wms_clt_pedidos WHERE origem = 'PED' AND ROWNUM <= 5) pe
  JOIN {{esquema}}.wms_clt_pedidos_item it ON it.origem = pe.origem AND it.numero = pe.numero
 ORDER BY pe.numero, it.seq;

-- C4. 5 NFs de entrada recentes com os itens
SELECT n.codigo_erp, n.numero_nota, n.serie, n.codoper, n.data_entrada,
       n.parceiro_codigo_erp, n.valor_total_nota,
       i.produto_codigo_erp, i.unidade, i.quantidade, i.valor_unitario
  FROM (SELECT * FROM {{esquema}}.wms_clt_nfent
         WHERE data_entrada >= TRUNC(SYSDATE) - 7 AND cancelada = 0 AND ROWNUM <= 5) n
  JOIN {{esquema}}.wms_clt_nfent_item i ON i.numtransent = n.numtransent
 ORDER BY n.numtransent, i.codprod;
