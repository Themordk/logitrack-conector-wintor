# Guia de instalação do Conector Winthor (0.7, em desenvolvimento)

Para quem está implantando. A configuração é feita no próprio aplicativo.

## Antes de começar

- Windows 10, 11 ou Server, 64 bits, sempre ligado, **fora do servidor do Winthor**.
- Acesso ao Oracle do Winthor (porta 1521) e saída para a internet na porta 443.
- Chave de API criada no WMS para o sistema “Conector Winthor”.
- O responsável pelo banco do Winthor disponível para aplicar os scripts.

## 1. Instalar

Execute o instalador como administrador. O Windows pode mostrar um aviso, porque o instalador ainda não tem assinatura digital: clique em **Mais informações › Executar assim mesmo**.

Se houver uma instalação manual da 0.4 em uma pasta `LogiTrack` ou `conector` na raiz do disco, a configuração, os segredos e a fila são importados, e a antiga é desativada. Feche a antiga antes. Nesse caso, a configuração já vem preenchida.

## 2. Preparar o banco do Winthor

Abra o aplicativo. No primeiro uso, ele mostra o assistente de configuração. Se o usuário e as views ainda não existem, informe o esquema e a filial em **Ainda não tem o usuário e as views?** e clique em **Salvar scripts**. Os arquivos vão para a pasta Documentos.

O responsável pelo banco aplica, nesta ordem:

1. `01_precheck_colunas.sql`: só leitura. O passo 1 precisa voltar **zero linhas**.
2. `02_views_wms_clt.sql`: cria as 15 views `WMS_CLT_*`. Não altera tabelas.
3. `04_usuario_conector.sql`: cria o usuário do conector. **Troque a senha** marcada no script.

Atualizando de uma versão anterior? Aplique de novo o `02` e só o passo 4 do `04`, porque o usuário já existe. A tela **Suporte** avisa quando as views estão em versão antiga.

Os scripts `03` e `05` são conferências, só de leitura, para validar os dados com o cliente.

## 3. Configurar no aplicativo

1. **Banco de dados:** servidor, porta, nome do serviço, usuário e senha. Clique em **Testar conexão**.
2. **Views do Winthor:** o aplicativo confere cada view e cada campo. Se algo faltar, clique em **Salvar arquivos para a TI**, mande à TI ou ao suporte do Winthor e, depois do ajuste, clique em **Conferir de novo**.
3. **WMS:** ambiente, endereço e chave de API. Sem a chave, dá para salvar em simulação e completar depois.
4. **O que enviar:** comece em **Simulação**, que lê tudo e não envia nada. Pedidos e notas ficam desligados até a data combinada. Os intervalos de leitura são editáveis.
5. **Conferir e salvar:** o Windows pede permissão de administrador, e o conector começa a rodar.

Para mudar depois, use o botão **Configurações** no painel.

## Horário de trabalho

Em **Configurações › O que enviar**, marque **Ler menos fora do horário de trabalho** para escolher o começo, o fim e o intervalo usado fora dele. O horário segue o fuso da filial. Os botões de ler agora continuam funcionando a qualquer hora.

## Suporte

A tela **Suporte** faz o diagnóstico, gera o pacote para o suporte (sem senha, chave ou dados de clientes) e mostra as últimas ações, com quem fez e o que mudou.

## Nota fiscal de saída

Quando o pedido é faturado, o conector registra no WMS a nota autorizada: número, série, chave, volumes e peso. Ela aparece na linha do tempo do pedido, na tela Documentos.

Nota cancelada no Winthor:

- **Pedido também cancelado:** o WMS recebe o cancelamento da nota, cancela o pedido e desfaz a separação.
- **Pedido faturado de novo:** o WMS recebe a nota nova e depois o cancelamento da antiga. O pedido continua.
- **Pedido ainda aberto, sem nota nova:** o conector segura o cancelamento e abre uma pendência para o supervisor segurar a expedição.

Confirme com o consultor do Winthor os campos `SITUACAONFE`, `AMBIENTENFE` e `NUMVOLUME`, usados na view `WMS_CLT_NFSAIDA`.

## Conciliação diária

Todos os dias, no horário escolhido em Configurações (padrão 03:00), o conector compara os documentos dos últimos dias nos dois sistemas e mostra na tela **Conciliação** o que falta no WMS, o que só vale no WMS e o que tem itens diferentes. O botão **Comparar agora** faz o mesmo na hora, e **Salvar planilha** gera um arquivo que o Excel abre. A comparação só lê: quem acerta é uma pessoa.

- Documento na fila, em Pendências ou liberado há pouco aparece como “ainda a caminho”, e não como diferença.
- Pedido faturado com menos do que foi ao WMS é tratado como corte, e não como diferença.
- Se o computador estava desligado no horário, a comparação roda quando ele voltar, no mesmo dia.
- Toda diferença é lida duas vezes antes de aparecer. Produto que girou durante a comparação não entra na lista.
- **Estoque:** vem desligado. Ligue depois da contagem inicial no WMS. Antes, confirme com o consultor do Winthor se o saldo do depósito é o estoque gerencial (`QTESTGER`), usado na view `WMS_CLT_ESTOQUE`.

## Views incompletas

A leitura que depende de uma view incompleta fica parada, com o motivo no painel, e volta sozinha quando a view é corrigida. As outras leituras continuam.

## Erros comuns

| O que aparece | O que fazer |
| --- | --- |
| Formato antigo de senha (`NJS-116`) | Instale o Oracle Instant Client 19 de 64 bits e marque **Usar o Oracle Instant Client** no assistente |
| O servidor não respondeu | Confira o endereço, a porta 1521 e o firewall |
| O WMS recusou a chave | Confira se a chave foi copiada inteira, se está ativa e se é do mesmo ambiente |
| Pedido com a data errada | Confira o fuso da filial em Configurações |

## Pela linha de comando

Os comandos continuam disponíveis para o suporte, na pasta `servico` do programa: `conector diagnostico`, `conector status`, `conector gerar-sql` e `conector configurar`.

## Onde ficam os arquivos

`C:\ProgramData\CORE LogiTrack\Conector Winthor`: `config`, `dados` (fila), `copias` (últimos 7 dias) e `logs`. Atualizar ou desinstalar não apaga essa pasta, a não ser que a opção seja marcada na desinstalação.
