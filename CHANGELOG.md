# Histórico de versões

## 0.8.0 · em desenvolvimento

**Ligação com o WMS** (precisa do WMS com as rotas do conector; sem elas, tudo segue como na 0.7)
- O computador se registra no WMS. Só um por empresa lê e envia: o segundo para e mostra qual está no lugar. A troca é liberada na tela do WMS e então acontece sozinha, sem perder a fila.
- Sinal de vida a cada 5 minutos: Winthor, fila, espaço em disco, rotinas e versão das views. É ele que permite o aviso de conector parado.
- Três pedidos a distância, e só eles: diagnóstico, rodar uma leitura e tentar de novo um documento. Cada pedido roda uma vez.
- Aviso de versão nova na tela Suporte.

**Computador trocado ou fila perdida**
- Com a fila nova, o conector pergunta ao WMS o que já foi enviado antes de ler pedidos e notas, e volta a acompanhar cancelamento e alteração. Nada é enviado de novo.
- Documento que não existe neste Winthor não é tocado. Pedido ainda não marcado é conferido e marcado pelo caminho de sempre.

**Selo dos itens**
- Todo documento vai com um código calculado dos itens. O WMS refaz a conta com o que recebeu e com o que gravou e recusa o documento inteiro se não bater. O conector manda mais uma vez e, se repetir, para e avisa.

## 0.7.0 · em desenvolvimento

**Pedido alterado no Winthor**
- Pedido ou requisição que muda depois de ir ao WMS é cancelado lá e reenviado sozinho, inteiro e conferido de novo. Vale para itens, quantidade, cliente, tipo e rota. Mudança só de observação, vendedor ou valor não desfaz a separação.
- Se o WMS não deixa cancelar, por exemplo com a conferência já iniciada, o painel mostra o que mudou e o conector tenta de novo a cada 30 minutos.
- Se o pedido volta ao que era, a troca é desfeita. Nota de entrada alterada continua virando pendência.
- Precisa que a conexão no WMS permita reenviar pedido cancelado. `movimentos.reenviarAlterados: false` volta a só avisar.

**Telas novas**
- Documentos: busca pelo número do pedido, da requisição ou da nota, com a linha do tempo e os itens enviados.
- Pendências: agrupadas pelo motivo, com quem resolve e o que fazer. Tentar de novo não pede mais administrador e fica registrado com o usuário do Windows.
- As telas mostram número e código do cliente, nunca nome ou CPF/CNPJ.

**Conciliação diária**
- Uma vez por dia (03:00, editável), compara pedidos, requisições e notas dos últimos 3 dias no Winthor e no WMS, nos dois sentidos: o que falta no WMS, o que está cancelado em um só, e itens ou quantidades diferentes.
- Comparação de estoque por produto, desligada até a contagem inicial no WMS.
- Tela Conciliação com o resultado, quem resolve, desde quando a diferença existe e a planilha para o Excel. Só leitura nos dois sistemas.
- Toda diferença, de documento ou de estoque, é lida duas vezes antes de aparecer. O que está na fila ou em Pendências não conta como diferença.

**Nota fiscal de saída**
- Pedido faturado: a nota autorizada vai para o pedido no WMS, com número, série, chave, volumes e peso. Mudou no Winthor, atualiza.
- Nota cancelada só cancela o pedido no WMS quando ele também está cancelado no Winthor. Se foi faturado de novo, só a nota é trocada. Se continua aberto, o conector segura e avisa o supervisor. `movimentos.segurarNotaCancelada: false` avisa o WMS na hora.
- `movimentos.notaSaida: false` desliga. O intervalo fica em Configurações.

**Linhas do pedido**
- Cada linha do pedido vai separada, com o seu número. Antes, o mesmo produto em duas linhas era somado.
- A leitura de volta confere linha por linha.

**Suporte e configuração**
- Tela Suporte: diagnóstico, pacote para o suporte, dados do conector e últimas ações, com quem fez, o valor antigo e o novo. Senha e chave nunca aparecem.
- Configurações: ler menos fora do horário de trabalho, voltar ao padrão, e aviso quando a leitura demora mais da metade do intervalo.

**Leitura mais leve**
- Nota de entrada que não mudou não tem mais os itens lidos a cada ciclo. O conector compara um resumo que vem na própria view.
- As views têm versão. O assistente e o diagnóstico avisam quando o banco está com scripts antigos.

**Banco do Winthor**
- Script 02 na versão 1.3: views novas `WMS_CLT_PEDIDOS_TODOS`, `WMS_CLT_ESTOQUE`, `WMS_CLT_NFSAIDA` e `WMS_CLT_VERSAO`. É preciso aplicar os scripts 02 e 04 de novo; o assistente mostra o que falta.
## 0.6.1 · em teste

- Corrigido: em Windows sem PowerShell (edições "Lite"), usar a pasta do Instant Client, salvar a configuração ou iniciar o serviço pelo aplicativo falhava com "The system cannot find the path specified". A permissão de administrador agora é pedida direto ao Windows.

## 0.6.0 · em teste

**Configuração dentro do aplicativo**
- No primeiro uso, o aplicativo abre um assistente: banco de dados, views do Winthor, WMS, o que enviar e salvar. Não é mais preciso editar arquivo nem usar o Prompt.
- A conexão com o Oracle é testada na hora, com a conta do serviço, e o erro vem explicado. Aceita nome do serviço ou SID, e indica quando o banco exige o Instant Client.
- Conferência das views campo a campo: mostra a view que não existe, o campo que falta, para que ele serve e o que veio com o tipo errado. Um botão salva o relatório e os scripts preenchidos para mandar à TI.
- Botão Configurações no painel, com os intervalos de leitura editáveis. Salvar pede administrador do Windows e fica registrado.

**Integridade e segurança**
- Leitura que depende de uma view incompleta não acontece: a rotina para e diz o que falta. As outras seguem.
- A senha e a chave salvas nunca voltam para a tela e não são reaproveitadas em outro servidor, usuário ou endereço.
- Trocar o WMS, o esquema ou a filial começa uma fila nova; a anterior fica guardada.

## 0.5.0 · em teste

Primeira versão instalável. Substitui a instalação manual da 0.4.

**Conferência dos documentos**
- Documento lido pela metade não é enviado: o número de itens e o valor precisam bater com o cabeçalho.
- Cabeçalho e itens são lidos no mesmo instante do banco.
- Nota nova só é enviada depois de vir igual em duas leituras, com 2 minutos entre elas.
- Pedido, requisição e nota são lidos de volta no WMS e comparados item a item. Antes, só o pedido.
- Documento recusado por tamanho é tentado mais uma vez e vira pendência. Antes, repetia sem parar.

**Funcionamento**
- Queda de internet ou do WMS por vários dias não manda documento para a quarentena.
- A data do documento segue o fuso da filial (configuração `fuso`), e não o do Windows.
- A trava contra dois processos passou a ser do sistema operacional.
- Rotinas podem ser pausadas e rodadas na hora. A leitura de cadastros ganhou intervalo próprio.

**Segurança e recuperação**
- Conteúdo da fila cifrado no disco. A fila da 0.4 é convertida na primeira abertura.
- Cópia diária da fila, com conferência. Se a fila estragar, a cópia boa mais recente volta sozinha.
- Serviço com conta própria do Windows, sem poderes de administrador.

**Instalação**
- Programa único, instalador em português, serviço que inicia com o Windows, aplicativo com ícone ao lado do relógio.
- Importa a configuração, os segredos e a fila da 0.4 e desativa a instalação antiga.
- Comandos novos: `status`, `autoteste`, `gerar-sql`, `importar-04`.
