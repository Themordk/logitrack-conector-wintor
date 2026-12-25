//! Pastas e arquivos do conector. Os mesmos de motor/caminhos.ts do serviço.

use std::path::PathBuf;

pub const NOME_SERVICO: &str = "LogiTrackConectorWinthor";
pub const PORTA_API_PADRAO: u16 = 17895;

/// C:\ProgramData\CORE LogiTrack\Conector Winthor
pub fn pasta_dados() -> PathBuf {
    if let Ok(p) = std::env::var("LT_CONECTOR_DIR") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    let base = std::env::var("ProgramData")
        .or_else(|_| std::env::var("PROGRAMDATA"))
        .unwrap_or_else(|_| String::from(r"C:\ProgramData"));
    PathBuf::from(base).join("CORE LogiTrack").join("Conector Winthor")
}

/// Código da interface local que qualquer usuário deste computador pode ler.
pub fn arquivo_token() -> PathBuf {
    pasta_dados().join("api-token")
}

/// O programa do serviço, ao lado do aplicativo instalado.
pub fn programa_servico() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?.parent()?.join("servico").join("conector.exe");
    exe.exists().then_some(exe)
}

pub fn pasta_logs() -> PathBuf {
    pasta_dados().join("logs")
}

pub fn porta_api() -> u16 {
    std::env::var("LT_CONECTOR_PORTA")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(PORTA_API_PADRAO)
}
