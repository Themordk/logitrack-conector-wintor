# CORE LogiTrack - Conector Winthor

Programa que liga o Winthor (Oracle) ao WMS CORE LogiTrack. Roda como serviço do Windows na rede do cliente: lê o Winthor, envia ao WMS e só dá um documento por entregue depois de ler de volta e conferir item a item.

> Versão de teste publicada: 0.6. Em desenvolvimento: 0.7. Vai do Winthor para o WMS. O retorno do WMS para o Winthor chega na 0.9.

## Instalar

1. Baixe o instalador em **Releases** e execute como administrador, em uma máquina separada do servidor do Winthor.
2. Siga o [guia de instalação](docs/guia-de-instalacao.md).

Não precisa instalar Node nem Oracle Client. A exceção é banco com senha no formato antigo (erro `NJS-116`): veja o guia.

## Como o repositório está dividido

| Pasta | Conteúdo |
| --- | --- |
| `motor/` | Fila em disco, envio, conferência, cofre, cópia diária e interface local. Não conhece o Winthor |
| `winthor/` | Leitura das views, transformação dos dados, marcação do pedido e scripts do banco |
| `programa/` | Linha de comando, processo do serviço, instalação e importação da 0.4 |
| `app/` | Aplicativo (Tauri e React) e instalador |
| `testes/` | WMS e Winthor simulados; `testes/oracle/` roda contra um Oracle de verdade |

## Desenvolver

Precisa de Node 22.

```bash
npm ci
npm test                 # testes do motor e do Winthor simulado
npm run exe:linux        # programa único, para testar
npm run exe:win          # saida/conector.exe
cd app && npm ci && npm run dev   # telas com dados inventados em http://127.0.0.1:1421
```

Teste contra Oracle: `ORACLE_TESTE=host:1521/SERVICO ORACLE_TESTE_SENHA=... npm run test:oracle`. Ele apaga e recria os usuários `ERPTESTE` e `LOGITRACK_CONECTOR`: use só um banco descartável.

## Regras do repositório

- Nunca entram aqui: senha, chave, nome, endereço ou dado de cliente.
- Toda mudança passa por pull request, com os testes do GitHub em verde.
- Os scripts em `winthor/sql/` são modelos: esquema e filial são preenchidos por `conector gerar-sql`.
- Versão de teste: commit com `[publicar-teste]` na mensagem. Versão final: só com aprovação do dono, pela tela Actions.
