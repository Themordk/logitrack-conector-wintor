//! Comandos chamados pela janela (src/lib/conector.ts).

use crate::caminhos;
use crate::diagnostico;
use crate::estado;
use crate::servico::{self, SituacaoServico};
use crate::sistema::{self, Elevado};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// Leitura completa do estado (usada pela janela e pela bandeja).
pub fn ler_status(versao_app: &str) -> Value {
    let (conector, erro) = match servico::get("/v1/status", Duration::from_secs(4)) {
        Ok(v) if v.get("fase").is_some() => (Some(v), None),
        Ok(v) => (None, v["mensagem"].as_str().map(str::to_string)),
        Err(e) => (None, Some(e)),
    };
    let mut situacao = servico::situacao();
    if situacao == SituacaoServico::Desconhecido && conector.is_some() {
        // sc.exe indisponível (fora do Windows) mas a interface responde
        situacao = SituacaoServico::Rodando;
    }
    let indicador = estado::calcular(situacao, conector.as_ref());
    json!({
        "indicador": indicador,
        "servico": situacao,
        "conector": conector,
        "erro": erro,
        "versaoApp": versao_app,
        "computador": computador(),
    })
}

pub fn computador() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| String::from("este computador"))
}

async fn em_segundo_plano<F>(f: F) -> Value
where
    F: FnOnce() -> Value + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .unwrap_or_else(|e| servico::sem_resposta(&e.to_string()))
}

fn acao(resultado: Result<Value, String>) -> Value {
    resultado.unwrap_or_else(|e| servico::sem_resposta(&e))
}

#[tauri::command]
pub async fn obter_status(app: AppHandle) -> Value {
    let versao = app.package_info().version.to_string();
    em_segundo_plano(move || ler_status(&versao)).await
}

#[tauri::command]
pub async fn obter_pendencias() -> Value {
    em_segundo_plano(|| acao(servico::get("/v1/pendencias?limite=100", Duration::from_secs(10)))).await
}

#[tauri::command]
pub async fn rodar_rotina(rotina: String) -> Value {
    em_segundo_plano(move || acao(servico::post("/v1/rotinas/rodar", json!({ "rotina": rotina }), Duration::from_secs(10)))).await
}

#[tauri::command]
pub async fn iniciar_servico() -> Value {
    em_segundo_plano(|| {
        let raiz = std::env::var("SystemRoot").unwrap_or_else(|_| String::from(r"C:\Windows"));
        let sc = format!(r"{raiz}\System32\sc.exe");
        match sistema::executar_elevado(&sc, &format!("start {}", caminhos::NOME_SERVICO)) {
            Elevado::Saida(0) | Elevado::Saida(1056) => json!({ "ok": true, "mensagem": "Serviço iniciado." }),
            Elevado::Saida(c) => json!({ "ok": false, "codigo": "FALHA_AO_INICIAR", "mensagem": format!("O Windows não conseguiu iniciar o serviço (código {c}). Abra os logs.") }),
            Elevado::Cancelado => json!({ "ok": false, "codigo": "CANCELADO", "mensagem": "Cancelado na permissão do Windows." }),
            Elevado::Erro(e) => json!({ "ok": false, "codigo": "ERRO", "mensagem": e }),
        }
    })
    .await
}

#[tauri::command]
pub fn abrir_pasta_logs() {
    let logs = caminhos::pasta_logs();
    sistema::abrir_no_explorer(&if logs.exists() { logs } else { caminhos::pasta_dados() }, false);
}

#[tauri::command]
pub async fn exportar_diagnostico(app: AppHandle) -> Value {
    let versao = app.package_info().version.to_string();
    let destino = app
        .path()
        .desktop_dir()
        .or_else(|_| app.path().download_dir())
        .unwrap_or_else(|_| std::env::temp_dir());
    em_segundo_plano(move || match diagnostico::exportar(&destino, &versao) {
        Ok(arquivo) => {
            sistema::abrir_no_explorer(&arquivo, true);
            json!({ "ok": true, "arquivo": arquivo.display().to_string() })
        }
        Err(e) => json!({ "ok": false, "codigo": "FALHA_NO_DIAGNOSTICO", "mensagem": format!("Não foi possível gerar o diagnóstico: {e}") }),
    })
    .await
}
