//! Resumo do estado do conector: uma regra só para o selo da janela, o ícone
//! da bandeja e os avisos do Windows.

use crate::servico::SituacaoServico;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Nivel {
    Ok,
    Atencao,
    Erro,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Indicador {
    pub nivel: Nivel,
    pub titulo: String,
    pub detalhe: String,
}

fn ind(nivel: Nivel, titulo: &str, detalhe: impl Into<String>) -> Indicador {
    Indicador { nivel, titulo: titulo.to_string(), detalhe: detalhe.into() }
}

fn numero(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}

/// Documentos parados esperando uma pessoa (pendências e recusados pelo WMS).
pub fn itens_para_olhar(c: &Value) -> u64 {
    numero(&c["fila"]["pendencias"]) + numero(&c["fila"]["emQuarentena"])
}

pub fn calcular(servico: SituacaoServico, conector: Option<&Value>) -> Indicador {
    let Some(c) = conector else {
        return match servico {
            SituacaoServico::NaoInstalado => ind(Nivel::Erro, "Serviço não instalado", "O serviço do conector não está instalado. Instale o conector de novo."),
            SituacaoServico::Parado | SituacaoServico::Parando => ind(Nivel::Erro, "Serviço parado", "O serviço do conector está parado. Nada vai do Winthor para o WMS."),
            _ => ind(Nivel::Atencao, "Iniciando", "O serviço do conector está iniciando."),
        };
    };
    let mensagem = c["mensagem"].as_str().unwrap_or("");
    match c["fase"].as_str().unwrap_or("") {
        "aguardando_configuracao" => return ind(Nivel::Atencao, "Falta configurar", mensagem),
        "iniciando" => return ind(Nivel::Atencao, "Iniciando", "O conector está iniciando."),
        "erro" => return ind(Nivel::Erro, "Com erro", if mensagem.is_empty() { "O conector parou por um erro. Abra os logs." } else { mensagem }),
        _ => {}
    }
    if c["wms"]["chaveRecusada"].as_bool() == Some(true) {
        return ind(Nivel::Erro, "Chave recusada", "O WMS recusou a chave de API deste conector. Confira a chave na tela Integração ERP.");
    }
    if c["vinculo"]["situacao"].as_str() == Some("recusado") {
        return if c["vinculo"]["codigo"].as_str() == Some("INSTALACAO_DESATIVADA") {
            ind(Nivel::Erro, "Desativado no WMS", "Este conector foi desativado no WMS. Nada é lido nem enviado.")
        } else {
            ind(Nivel::Erro, "Outro computador", "O conector desta empresa roda em outro computador. Este não lê nem envia.")
        };
    }
    if c["oracle"]["conectado"].as_bool() == Some(false) {
        let erro = c["oracle"]["erro"].as_str().unwrap_or("");
        return if erro.is_empty() {
            ind(Nivel::Atencao, "Conectando", "Conectando ao banco do Winthor.")
        } else {
            ind(Nivel::Erro, "Sem o Winthor", format!("O banco do Winthor não está respondendo. O que já foi lido continua sendo enviado. {erro}"))
        };
    }
    if c["wms"]["pausadoPorFalha"].as_bool() == Some(true) {
        return ind(Nivel::Erro, "Sem o WMS", "O WMS não está respondendo. Nada se perde: o envio volta sozinho.");
    }
    let olhar = itens_para_olhar(c);
    if olhar > 0 {
        return ind(Nivel::Atencao, "Com pendências", if olhar == 1 { "1 documento precisa de atenção.".into() } else { format!("{olhar} documentos precisam de atenção.") });
    }
    let pausadas = c["rotinas"].as_array().map(|r| r.iter().filter(|x| x["pausada"].as_bool() == Some(true)).count()).unwrap_or(0);
    if pausadas > 0 {
        return ind(Nivel::Atencao, "Leitura pausada", if pausadas == 1 { "1 rotina está pausada.".into() } else { format!("{pausadas} rotinas estão pausadas.") });
    }
    if c["modo"].as_str() == Some("simulacao") {
        return ind(Nivel::Atencao, "Em simulação", "Lê o Winthor e não envia nada ao WMS.");
    }
    ind(Nivel::Ok, "Funcionando", "Winthor e WMS conectados.")
}

/// Texto do ícone da bandeja (o Windows corta em 127 caracteres).
pub fn dica_bandeja(i: &Indicador) -> String {
    let texto = format!("CORE LogiTrack - Conector Winthor\n{} · {}", i.titulo, i.detalhe);
    if texto.chars().count() <= 120 {
        texto
    } else {
        let mut t: String = texto.chars().take(117).collect();
        t.push('…');
        t
    }
}

#[cfg(test)]
mod testes {
    use super::*;
    use serde_json::json;

    fn rodando() -> Value {
        json!({
            "fase": "rodando", "mensagem": "", "modo": "normal",
            "oracle": { "conectado": true, "erro": null },
            "wms": { "chaveRecusada": false, "pausadoPorFalha": false },
            "fila": { "pendencias": 0, "emQuarentena": 0 },
            "rotinas": [{ "pausada": false }],
        })
    }
    fn calc(v: &Value) -> Indicador {
        calcular(SituacaoServico::Rodando, Some(v))
    }

    #[test]
    fn servico_fora_do_ar() {
        assert_eq!(calcular(SituacaoServico::Parado, None).nivel, Nivel::Erro);
        assert_eq!(calcular(SituacaoServico::NaoInstalado, None).titulo, "Serviço não instalado");
        assert_eq!(calcular(SituacaoServico::Rodando, None).nivel, Nivel::Atencao);
    }

    #[test]
    fn o_mais_grave_aparece_primeiro() {
        let mut v = rodando();
        assert_eq!(calc(&v).titulo, "Funcionando");
        v["modo"] = json!("simulacao");
        assert_eq!(calc(&v).titulo, "Em simulação");
        v["rotinas"][0]["pausada"] = json!(true);
        assert_eq!(calc(&v).titulo, "Leitura pausada");
        v["fila"]["pendencias"] = json!(2);
        v["fila"]["emQuarentena"] = json!(1);
        assert_eq!(calc(&v).detalhe, "3 documentos precisam de atenção.");
        v["wms"]["pausadoPorFalha"] = json!(true);
        assert_eq!(calc(&v).titulo, "Sem o WMS");
        v["oracle"] = json!({ "conectado": false, "erro": "sem resposta" });
        assert_eq!(calc(&v).titulo, "Sem o Winthor");
        v["vinculo"] = json!({ "situacao": "recusado", "codigo": "INSTALACAO_ATIVA" });
        assert_eq!(calc(&v).titulo, "Outro computador");
        v["wms"]["chaveRecusada"] = json!(true);
        assert_eq!(calc(&v).titulo, "Chave recusada");
        v["fase"] = json!("aguardando_configuracao");
        assert_eq!(calc(&v).titulo, "Falta configurar");
    }

    #[test]
    fn conectando_nao_e_erro() {
        let mut v = rodando();
        v["oracle"] = json!({ "conectado": false, "erro": null });
        assert_eq!(calc(&v).nivel, Nivel::Atencao);
    }

    #[test]
    fn dica_curta() {
        assert!(dica_bandeja(&ind(Nivel::Erro, "Com erro", "x".repeat(300))).chars().count() <= 120);
    }
}
