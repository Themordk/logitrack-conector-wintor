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
    em_segundo_plano(|| acao(servico::get("/v1/pendencias?limite=50", Duration::from_secs(10)))).await
}

#[tauri::command]
pub async fn listar_documentos(busca: String, tipo: String, grupo: String, limite: u32) -> Value {
    let filtros = [("busca", busca), ("tipo", tipo), ("grupo", grupo), ("limite", limite.to_string())];
    em_segundo_plano(move || acao(servico::get_com("/v1/documentos", &filtros, Duration::from_secs(15)))).await
}

#[tauri::command]
pub async fn detalhar_documento(entidade: String, chave: String) -> Value {
    let filtros = [("entidade", entidade), ("chave", chave)];
    em_segundo_plano(move || acao(servico::get_com("/v1/documentos/detalhe", &filtros, Duration::from_secs(15)))).await
}

/// Quem está usando o Windows, para o registro das ações feitas à mão.
fn usuario() -> String {
    std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_else(|_| String::from("não informado"))
}

/// Acrescenta quem pediu ao que veio da janela.
fn com_usuario(mut corpo: Value) -> Value {
    if let Some(m) = corpo.as_object_mut() {
        m.insert("usuario".into(), json!(usuario()));
    }
    corpo
}

#[tauri::command]
pub async fn tentar_de_novo(alvo: Value) -> Value {
    em_segundo_plano(move || acao(servico::post("/v1/pendencias/tentar", com_usuario(alvo), Duration::from_secs(15)))).await
}

#[tauri::command]
pub async fn resolver_pendencia(alvo: Value) -> Value {
    em_segundo_plano(move || acao(servico::post("/v1/pendencias/resolver", com_usuario(alvo), Duration::from_secs(15)))).await
}

#[tauri::command]
pub async fn obter_conciliacao() -> Value {
    em_segundo_plano(|| acao(servico::get("/v1/conciliacao?limite=200", Duration::from_secs(15)))).await
}

/// Diferenças da conciliação, em Documentos, num arquivo que o Excel abre direto.
#[tauri::command]
pub async fn salvar_planilha_conciliacao(app: AppHandle) -> Value {
    let base = pasta_de_material(&app);
    em_segundo_plano(move || {
        let r = acao(servico::get("/v1/conciliacao/planilha", Duration::from_secs(30)));
        let (Some(nome), Some(conteudo)) = (r["nome"].as_str(), r["conteudo"].as_str()) else {
            return r;
        };
        match gravar_arquivos(&base, &[(nome.to_string(), conteudo.to_string())]) {
            Ok(pasta) => {
                let arquivo = pasta.join(nome);
                sistema::abrir_no_explorer(&arquivo, true);
                json!({ "ok": true, "arquivo": arquivo.display().to_string() })
            }
            Err(e) => json!({ "ok": false, "codigo": "FALHA_AO_GRAVAR", "mensagem": format!("Não foi possível gravar a planilha: {e}") }),
        }
    })
    .await
}

/// Abre conexões novas com o banco e com o WMS: pode levar mais de um minuto.
#[tauri::command]
pub async fn fazer_diagnostico() -> Value {
    em_segundo_plano(|| acao(servico::post("/v1/diagnostico", json!({}), Duration::from_secs(170)))).await
}

#[tauri::command]
pub async fn listar_acoes() -> Value {
    em_segundo_plano(|| acao(servico::get("/v1/acoes?limite=30", Duration::from_secs(10)))).await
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

// ------------------------------------------------------------------ assistente de configuração

/// Rotas do assistente que a janela pode chamar, com o tempo máximo de cada uma.
fn rota_configuracao(acao: &str) -> Option<(&'static str, u64)> {
    match acao {
        "testar-oracle" => Some(("/v1/configuracao/testar-oracle", 170)),
        "conferir-views" => Some(("/v1/configuracao/conferir-views", 170)),
        "testar-wms" => Some(("/v1/configuracao/testar-wms", 60)),
        _ => None,
    }
}

#[tauri::command]
pub async fn ler_configuracao() -> Value {
    em_segundo_plano(|| acao(servico::get("/v1/configuracao", Duration::from_secs(15)))).await
}

#[tauri::command]
pub async fn testar_configuracao(rotina: String, corpo: Value) -> Value {
    em_segundo_plano(move || match rota_configuracao(&rotina) {
        Some((rota, segundos)) => acao(servico::post(rota, corpo, Duration::from_secs(segundos))),
        None => json!({ "ok": false, "codigo": "ACAO_INEXISTENTE", "mensagem": "Ação desconhecida." }),
    })
    .await
}

/// Manda o rascunho ao serviço e pede a permissão de administrador para aplicar.
fn preparar_e_confirmar(rota: &str, corpo: Value) -> Value {
    let r = acao(servico::post(rota, corpo, Duration::from_secs(30)));
    if r["ok"] != json!(true) {
        return r;
    }
    let id = r["id"].as_str().unwrap_or_default().to_string();
    if !id_valido(&id) {
        return json!({ "ok": false, "codigo": "ERRO", "mensagem": "Resposta inesperada do serviço." });
    }
    let Some(exe) = caminhos::programa_servico() else {
        return json!({ "ok": false, "codigo": "SEM_PROGRAMA", "mensagem": "O programa do serviço não foi encontrado. Instale o conector de novo." });
    };
    match sistema::executar_elevado(&exe.display().to_string(), &format!("confirmar-configuracao --id {id}")) {
        Elevado::Saida(0) => json!({ "ok": true, "mensagem": "Configuração salva." }),
        Elevado::Saida(4) => json!({ "ok": false, "codigo": "VENCIDO", "mensagem": "A confirmação demorou demais. Tente de novo." }),
        Elevado::Saida(c) => json!({ "ok": false, "codigo": "FALHA_AO_SALVAR", "mensagem": format!("Não foi possível salvar (código {c}). Abra os logs.") }),
        Elevado::Cancelado => json!({ "ok": false, "codigo": "CANCELADO", "mensagem": "Cancelado na permissão do Windows. Nada foi alterado." }),
        Elevado::Erro(e) => json!({ "ok": false, "codigo": "ERRO", "mensagem": e }),
    }
}

/// O código entra na linha de comando do programa com permissão de administrador.
fn id_valido(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

#[tauri::command]
pub async fn salvar_configuracao(dados: Value) -> Value {
    em_segundo_plano(move || preparar_e_confirmar("/v1/configuracao/preparar", json!({ "dados": dados }))).await
}

#[tauri::command]
pub async fn liberar_instant_client(pasta: String) -> Value {
    em_segundo_plano(move || preparar_e_confirmar("/v1/configuracao/preparar-pasta", json!({ "libDir": pasta }))).await
}

/// Relatório das views e scripts do banco, em Documentos, para mandar à TI.
#[tauri::command]
pub async fn salvar_material_ti(app: AppHandle, relatorio: Option<String>, esquema: String, filial: String) -> Value {
    let base = pasta_de_material(&app);
    em_segundo_plano(move || {
        let mut arquivos: Vec<(String, String)> = Vec::new();
        if let Some(r) = relatorio {
            arquivos.push(("views-do-winthor.txt".into(), r));
        }
        let mut aviso = Value::Null;
        let r = acao(servico::post("/v1/configuracao/scripts", json!({ "esquema": esquema, "filial": filial }), Duration::from_secs(15)));
        if r["ok"] == json!(true) {
            for a in r["arquivos"].as_array().into_iter().flatten() {
                if let (Some(n), Some(c)) = (a["nome"].as_str(), a["conteudo"].as_str()) {
                    arquivos.push((n.to_string(), c.to_string()));
                }
            }
        } else {
            aviso = r["mensagem"].clone();
        }
        if arquivos.is_empty() {
            return r;
        }
        match gravar_arquivos(&base, &arquivos) {
            Ok(pasta) => {
                sistema::abrir_no_explorer(&pasta, false);
                json!({ "ok": true, "pasta": pasta.display().to_string(), "aviso": aviso })
            }
            Err(e) => json!({ "ok": false, "codigo": "FALHA_AO_GRAVAR", "mensagem": format!("Não foi possível gravar os arquivos: {e}") }),
        }
    })
    .await
}

/// Pasta do conector em Documentos de quem está usando.
fn pasta_de_material(app: &AppHandle) -> std::path::PathBuf {
    app.path()
        .document_dir()
        .or_else(|_| app.path().desktop_dir())
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("CORE LogiTrack - Conector Winthor")
}

fn gravar_arquivos(pasta: &std::path::Path, arquivos: &[(String, String)]) -> std::io::Result<std::path::PathBuf> {
    std::fs::create_dir_all(pasta)?;
    for (nome, conteudo) in arquivos {
        let simples = std::path::Path::new(nome).file_name().map(|n| n.to_owned());
        let Some(simples) = simples else { continue };
        // Marca de UTF-8: sem ela, o Bloco de Notas e o SQL Developer podem trocar os acentos do relatório.
        let texto = if nome.ends_with(".txt") { format!("\u{feff}{conteudo}") } else { conteudo.clone() };
        std::fs::write(pasta.join(simples), texto)?;
    }
    Ok(pasta.to_path_buf())
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn so_aceita_codigo_de_confirmacao_no_formato_do_servico() {
        assert!(id_valido("0123456789abcdef0123456789abcdef"));
        assert!(!id_valido("0123456789abcdef0123456789abcde "));
        assert!(!id_valido("x --pasta C:\\outra"));
        assert!(rota_configuracao("aplicar").is_none());
    }

    #[test]
    fn grava_o_material_da_ti_sem_sair_da_pasta() {
        let pasta = std::env::temp_dir().join(format!("lt-material-{}", std::process::id()));
        gravar_arquivos(&pasta, &[("views-do-winthor.txt".into(), "Relatório".into()), ("../fora.sql".into(), "select 1".into())]).unwrap();
        assert!(std::fs::read_to_string(pasta.join("views-do-winthor.txt")).unwrap().ends_with("Relatório"));
        assert!(pasta.join("fora.sql").exists());
        std::fs::remove_dir_all(&pasta).unwrap();
    }
}
