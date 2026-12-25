/* =====================================================================
   CORE LogiTrack x Winthor — Fase A
   04_usuario_conector.sql

   POR QUE ESTE SCRIPT (recomendado antes do go-live, não obrigatório)
   Segurança: o conector passa a usar um usuário que só consegue LER as
   15 views WMS_CLT_* e MARCAR o pedido como importado (LOCALIZACAOPEDIDO
   e DTWMS), em vez do SYSTEM, que pode alterar qualquer coisa do banco.
   O perfil próprio evita que a senha expire e pare o conector.

   ATENÇÃO: este script NÃO resolve o erro NJS-116 (formato antigo de senha).
   Esse erro vem do parâmetro sec_case_sensitive_logon = FALSE do banco e é
   resolvido com o modo Thick do conector (Oracle Instant Client). NÃO altere
   esse parâmetro: o Winthor pode depender dele.

   COMO USAR
   - Rode conectado como SYSTEM (ou outro DBA), no DBeaver, com
     "Executar script" (Alt+X).
   - Antes, troque a senha na linha marcada com <<< SENHA. Use uma senha
     forte (letras, números e símbolo) e guarde: ela será digitada no
     aplicativo do conector.
   - Não altera nada nas tabelas do Winthor.
   - Versão anterior já instalada: rode só o PASSO 4 (o usuário já existe).

   DESFAZER: ver bloco "ROLLBACK" no fim.
   ===================================================================== */


/* ---------------------------------------------------------------------
   PASSO 1 — Diagnóstico (só leitura)
   --------------------------------------------------------------------- */
SELECT username, password_versions, account_status, profile
  FROM dba_users
 WHERE username IN ('SYSTEM', '{{ESQUEMA}}');

-- Esperado: FALSE (é o que obriga o modo Thick no conector).
SELECT name, value FROM v$parameter WHERE name = 'sec_case_sensitive_logon';


/* ---------------------------------------------------------------------
   PASSO 2 — Perfil sem expiração de senha
   Sem isto, o perfil padrão do Oracle costuma expirar a senha em 180 dias
   e o conector pararia sozinho meses depois do go-live.
   - Senha não expira.
   - 10 tentativas erradas bloqueiam por 1 hora (desbloqueia sozinho),
     para uma senha errada na configuração não travar a conta de vez.
   --------------------------------------------------------------------- */
CREATE PROFILE logitrack_conector_perfil LIMIT
  PASSWORD_LIFE_TIME    UNLIMITED
  PASSWORD_GRACE_TIME   UNLIMITED
  FAILED_LOGIN_ATTEMPTS 10
  PASSWORD_LOCK_TIME    1/24
  SESSIONS_PER_USER     4;


/* ---------------------------------------------------------------------
   PASSO 3 — Usuário do conector
   --------------------------------------------------------------------- */
CREATE USER logitrack_conector
  IDENTIFIED BY "TroqueEstaSenha#2026"            -- <<< SENHA
  PROFILE logitrack_conector_perfil
  ACCOUNT UNLOCK;

GRANT CREATE SESSION TO logitrack_conector;


/* ---------------------------------------------------------------------
   PASSO 4 — Permissões mínimas
   Leitura só das views do conector.
   --------------------------------------------------------------------- */
GRANT SELECT ON {{esquema}}.wms_clt_tipos_movimento  TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_rotas            TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_grupos           TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_parceiros        TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_produtos         TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_embalagens       TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_nfent            TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_nfent_item       TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_pedidos          TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_pedidos_todos    TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_pedidos_item     TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_pedidos_situacao TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_estoque          TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_nfsaida          TO logitrack_conector;
GRANT SELECT ON {{esquema}}.wms_clt_versao           TO logitrack_conector;

-- Marcação do pedido importado: UPDATE só nas duas colunas.
GRANT UPDATE (localizacaopedido, dtwms) ON {{esquema}}.pcpedc TO logitrack_conector;
-- O UPDATE filtra por NUMPED, POSICAO e CODFILIAL; a partir do Oracle 12.2
-- isso exige também permissão de leitura na tabela (SQL92_SECURITY).
-- SELECT também permite ao conector travar o cabeçalho (SELECT ... FOR UPDATE WAIT 5)
-- enquanto confere o pedido com o WMS, na mesma transação da marcação (v0.4.0).
-- (READ não serve: não permite FOR UPDATE.)
GRANT SELECT ON {{esquema}}.pcpedc TO logitrack_conector;


/* ---------------------------------------------------------------------
   PASSO 5 — Conferência
   PASSWORD_VERSIONS deve conter 11G e/ou 12C (não só 10G).
   (Com sec_case_sensitive_logon = FALSE o banco continua autenticando pelo
   formato 10G; por isso o conector precisa do modo Thick de qualquer forma.)
   --------------------------------------------------------------------- */
SELECT username, password_versions, account_status, profile
  FROM dba_users
 WHERE username = 'LOGITRACK_CONECTOR';

SELECT privilege, owner, table_name, column_name
  FROM (SELECT privilege, owner, table_name, NULL AS column_name FROM dba_tab_privs WHERE grantee = 'LOGITRACK_CONECTOR'
        UNION ALL
        SELECT privilege, owner, table_name, column_name FROM dba_col_privs WHERE grantee = 'LOGITRACK_CONECTOR')
 ORDER BY table_name, privilege;


/* =====================================================================
   DEPOIS DO SCRIPT
   No aplicativo do conector, abra Configurações > Banco de dados, informe
   o usuário LOGITRACK_CONECTOR e a senha nova, e clique em Testar conexão.
   O passo seguinte, Views do Winthor, confere as 15 views campo a campo.
   ===================================================================== */


/* =====================================================================
   ROLLBACK
   =====================================================================
DROP USER logitrack_conector;
DROP PROFILE logitrack_conector_perfil;
*/
