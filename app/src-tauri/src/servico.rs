//! Conversa com o serviço do conector: situação no Windows (sc.exe) e a
//! interface local em 127.0.0.1, com o token gravado pelo serviço.
//! As chamadas saem daqui, e não da janela, porque o serviço recusa pedidos
//! com cabeçalho Origin (páginas da internet).

use crate::caminhos;
use crate::sistema;
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SituacaoServico {
    Rodando,
    Parado,
    Iniciando,
    Parando,
    NaoInstalado,
    Desconhecido,
}

/// Situação do serviço do conector pelo sc.exe. Os nomes dos
/// estados (RUNNING, STOPPED) não são traduzidos pelo Windows.
pub fn situacao() -> SituacaoServico {
    if !cfg!(windows) {
        return SituacaoServico::Desconhecido;
    }
    match sistema::comando("sc.exe").args(["query", caminhos::NOME_SERVICO]).output() {
        Ok(saida) => {
            let texto = String::from_utf8_lossy(&saida.stdout);
            interpretar_sc(saida.status.code(), &texto)
        }
        Err(_) => SituacaoServico::Desconhecido,
    }
}

pub fn interpretar_sc(codigo: Option<i32>, texto: &str) -> SituacaoServico {
    if codigo == Some(1060) || texto.contains("1060") && !texto.contains("RUNNING") && !texto.contains("STOPPED") {
        return SituacaoServico::NaoInstalado;
    }
    if texto.contains("START_PENDING") {
        SituacaoServico::Iniciando
    } else if texto.contains("STOP_PENDING") {
        SituacaoServico::Parando
    } else if texto.contains("RUNNING") {
        SituacaoServico::Rodando
    } else if texto.contains("STOPPED") {
        SituacaoServico::Parado
    } else {
        SituacaoServico::Desconhecido
    }
}

fn token() -> Result<String, String> {
    std::fs::read_to_string(caminhos::arquivo_token())
        .map(|t| t.trim().to_string())
        .map_err(|e| format!("Não foi possível ler o token da interface local ({e})."))
}

fn cliente_http(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(2))
        .timeout(timeout)
        .build()
}

fn url(rota: &str) -> String {
    format!("http://127.0.0.1:{}{}", caminhos::porta_api(), rota)
}

/// Resposta da interface local. Para 4xx/5xx o serviço devolve
/// `{ ok: false, codigo, mensagem }`, que segue para a janela.
fn ler(resposta: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
    match resposta {
        Ok(r) => r.into_json::<Value>().map_err(|e| e.to_string()),
        Err(ureq::Error::Status(_, r)) => r.into_json::<Value>().map_err(|e| e.to_string()),
        Err(ureq::Error::Transport(t)) => Err(t.to_string()),
    }
}

pub fn get(rota: &str, timeout: Duration) -> Result<Value, String> {
    let t = token()?;
    ler(cliente_http(timeout).get(&url(rota)).set("X-LT-Token", &t).call())
}

/// Consulta com filtros; o ureq cuida dos caracteres especiais.
pub fn get_com(rota: &str, filtros: &[(&str, String)], timeout: Duration) -> Result<Value, String> {
    let t = token()?;
    let mut r = cliente_http(timeout).get(&url(rota)).set("X-LT-Token", &t);
    for (nome, valor) in filtros.iter().filter(|(_, v)| !v.is_empty()) {
        r = r.query(nome, valor);
    }
    ler(r.call())
}

pub fn post(rota: &str, corpo: Value, timeout: Duration) -> Result<Value, String> {
    let t = token()?;
    ler(cliente_http(timeout).post(&url(rota)).set("X-LT-Token", &t).send_json(corpo))
}

/// Resposta de ação quando o serviço não respondeu.
pub fn sem_resposta(erro: &str) -> Value {
    json!({
        "ok": false,
        "codigo": "SERVICO_SEM_RESPOSTA",
        "mensagem": format!("O serviço do conector não respondeu. Confira se ele está rodando. ({erro})"),
    })
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn interpreta_sc_em_ingles_e_portugues() {
        let rodando = "SERVICE_NAME: LogiTrackConectorWinthor\n        TYPE               : 10  WIN32_OWN_PROCESS\n        STATE              : 4  RUNNING\n";
        assert_eq!(interpretar_sc(Some(0), rodando), SituacaoServico::Rodando);
        let parado = "NOME_DO_SERVIÇO: LogiTrackConectorWinthor\n        ESTADO             : 1  STOPPED\n";
        assert_eq!(interpretar_sc(Some(0), parado), SituacaoServico::Parado);
        assert_eq!(interpretar_sc(Some(0), "ESTADO : 2  START_PENDING"), SituacaoServico::Iniciando);
        assert_eq!(
            interpretar_sc(Some(1060), "[SC] EnumQueryServicesStatus:OpenService FALHA 1060:\n\nO serviço especificado não existe"),
            SituacaoServico::NaoInstalado
        );
        assert_eq!(interpretar_sc(Some(5), "Acesso negado"), SituacaoServico::Desconhecido);
    }
}
