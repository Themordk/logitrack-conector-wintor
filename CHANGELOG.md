# Histórico de versões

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
