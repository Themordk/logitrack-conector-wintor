/** Mensagens do Oracle em português, com o que fazer. */

/** Traduz os erros Oracle mais comuns para uma ação. */
export function explicarErroOracle(msg: string): string {
  const dicas: [RegExp, string][] = [
    [/ORA-01017/, 'Usuário ou senha do Oracle incorretos.'],
    [/ORA-28000/, 'O usuário do Oracle está bloqueado. Peça ao responsável pelo banco para desbloquear.'],
    [/ORA-28001/, 'A senha do usuário do Oracle venceu. Peça ao responsável pelo banco para renovar.'],
    [/ORA-01045/, 'O usuário existe, mas não tem permissão para entrar no banco (CREATE SESSION).'],
    [/ORA-12541|ECONNREFUSED|NJS-503|NJS-511/, 'Servidor Oracle não respondeu na porta informada (listener desligado ou firewall).'],
    [/ORA-12514|ORA-12505|NJS-518|NJS-519/, 'Nome do serviço não existe neste servidor Oracle.'],
    [/ORA-00942/, 'Tabela ou view não existe, ou o usuário não tem permissão de leitura.'],
    [/ORA-04063/, 'A view existe, mas está com erro no banco (inválida). Peça ao responsável pelo banco para recriar com o script 02.'],
    [/ORA-01031/, 'O usuário não tem a permissão necessária.'],
    [/ORA-00904/, 'Coluna inexistente na view (a view foi alterada).'],
    [/NJS-116/, 'O banco autentica pelo formato antigo de senha do Oracle 10g (parâmetro sec_case_sensitive_logon = FALSE, comum em bancos do Winthor), que o modo Thin do driver não aceita. Solução: instale o Oracle Instant Client 19 de 64 bits e marque o uso dele em Configurações (modo Thick). Não altere o parâmetro do banco sem validar com o Winthor.'],
    [/DPI-1047/, 'Oracle Instant Client não carregou. Confira se a pasta informada em Configurações tem o oci.dll de 64 bits, se o serviço do conector pode ler essa pasta e se o Microsoft Visual C++ Redistributable (x64, 2015-2022) está instalado.'],
    [/DPI-1072/, 'Versão do Oracle Instant Client não suportada. Use o Instant Client 19 ou mais novo.'],
    [/NJS-077|NJS-090|initOracleClient/i, 'O modo Thick precisa ser ativado antes da primeira conexão e só uma vez por processo; reinicie o conector.'],
    [/NJS-138|NJS-533/, 'Este banco exige o modo Thick do driver. Marque o uso do Oracle Instant Client em Configurações.'],
    [/ENOTFOUND|EAI_AGAIN/, 'Nome do servidor Oracle não encontrado (DNS).'],
    [/DPI-1080|NJS-123|NJS-510|ORA-12170|ORA-03156|timeout/i, 'O servidor demorou demais para responder. Confira o endereço, a porta e o firewall.'],
  ];
  const dica = dicas.find(([re]) => re.test(msg))?.[1];
  return dica ? `${dica} (${msg.split('\n')[0]})` : msg.split('\n')[0] ?? msg;
}
