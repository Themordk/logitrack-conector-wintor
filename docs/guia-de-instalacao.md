# Guia de instalação do Conector Winthor (0.5, teste)

Para quem está implantando. O assistente dentro do aplicativo chega na 0.6; nesta versão, a configuração é um arquivo.

## Antes de começar

- Windows 10, 11 ou Server, 64 bits, sempre ligado, **fora do servidor do Winthor**.
- Acesso ao Oracle do Winthor (porta 1521) e saída para a internet na porta 443.
- Chave de API criada no WMS para o sistema “Conector Winthor”.
- O responsável pelo banco do Winthor disponível para aplicar os scripts.

## 1. Instalar

Execute o instalador como administrador. O Windows pode mostrar um aviso, porque o instalador ainda não tem assinatura digital: clique em **Mais informações › Executar assim mesmo**.

Se houver uma instalação manual da 0.4 em uma pasta `LogiTrack` ou `conector` na raiz do disco, a configuração, os segredos e a fila são importados, e a antiga é desativada. Feche a antiga antes. Nesse caso, vá direto para o passo 4.

## 2. Preparar o banco do Winthor

No Prompt de Comando, como administrador:

```bat
cd "C:\Program Files\CORE LogiTrack - Conector Winthor\servico"
conector gerar-sql --esquema NOME_DO_ESQUEMA --filial 1 --pasta C:\scripts-winthor
```

O responsável pelo banco aplica, nesta ordem:

1. `01_precheck_colunas.sql`: só leitura. O passo 1 precisa voltar **zero linhas**.
2. `02_views_wms_clt.sql`: cria as 11 views `WMS_CLT_*`. Não altera tabelas.
3. `04_usuario_conector.sql`: cria o usuário do conector. **Troque a senha** marcada no script.

Os scripts `03` e `05` são conferências, só de leitura, para validar os dados com o cliente.

## 3. Configurar

Copie `conector.exemplo.json` (na pasta `servico`) para:

```
C:\ProgramData\CORE LogiTrack\Conector Winthor\config\conector.json
```

Preencha pelo menos:

| Campo | O que é |
| --- | --- |
| `ambiente` | `homologacao` ou `producao` |
| `modo` | `simulacao` para começar: lê tudo e não envia nada |
| `fuso` | Fuso da filial, por exemplo `America/Sao_Paulo` ou `America/Manaus` |
| `api.urlBase` | Endereço da API do WMS |
| `oracle.connectString` | `servidor:1521/servico` |
| `oracle.schema` e `oracle.filial` | Dono das tabelas do Winthor e código da filial |
| `movimentos.ativo` e `movimentos.dataCorte` | Pedidos e notas. Deixe desligado até a data combinada |

Depois, grave a senha do Oracle e a chave de API. Nada do que for digitado aparece na tela:

```bat
conector configurar
```

## 4. Conferir

```bat
conector diagnostico
```

Cada item sai como OK, AVISO ou FALHA, com a orientação. O serviço percebe a configuração em até 30 segundos, e o aplicativo ao lado do relógio mostra a situação. Mudou a configuração com o serviço já rodando? Reinicie o serviço.

## Erros comuns

| Mensagem | O que fazer |
| --- | --- |
| `NJS-116` | O banco usa senha no formato antigo. Instale o Oracle Instant Client 19 (64 bits), e configure `oracle.modoThick: true` e `oracle.libDir` com a pasta que tem o `oci.dll` |
| `ORA-12541` ou `ECONNREFUSED` | O servidor não respondeu na porta 1521: firewall ou banco parado |
| Chave recusada (401) | Confira a chave no WMS e rode `conector configurar` de novo |
| Pedido que chega com a data errada | Confira `fuso` na configuração |

## Onde ficam os arquivos

`C:\ProgramData\CORE LogiTrack\Conector Winthor`: `config`, `dados` (fila), `copias` (últimos 7 dias) e `logs`. Atualizar ou desinstalar não apaga essa pasta, a não ser que a opção seja marcada na desinstalação.
