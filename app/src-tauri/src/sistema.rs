//! Programas do Windows chamados pelo aplicativo: sc.exe, explorer e
//! PowerShell para pedir permissão de administrador. Nenhum valor externo
//! entra no texto do script: vai por variável de ambiente.

use std::process::{Command, Output};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Comando sem janela de console piscando.
pub fn comando(programa: &str) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(programa);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

fn powershell_exe() -> String {
    let raiz = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("windir"))
        .unwrap_or_else(|_| String::from(r"C:\Windows"));
    format!(r"{raiz}\System32\WindowsPowerShell\v1.0\powershell.exe")
}

/// Base64 do texto em UTF-16LE, formato do -EncodedCommand.
pub fn codificar_script(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64(&bytes)
}

fn base64(dados: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(dados.len().div_ceil(3) * 4);
    for bloco in dados.chunks(3) {
        let b = [bloco[0], *bloco.get(1).unwrap_or(&0), *bloco.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if bloco.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if bloco.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

pub fn powershell(script: &str, env: &[(&str, &str)]) -> std::io::Result<Output> {
    let mut c = comando(&powershell_exe());
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"])
        .arg(codificar_script(&format!("$ProgressPreference = 'SilentlyContinue'\n{script}")));
    for (k, v) in env {
        c.env(k, v);
    }
    c.output()
}

/// Resultado de um programa executado com permissão de administrador.
#[derive(Debug, PartialEq, Eq)]
pub enum Elevado {
    Saida(i32),
    Cancelado,
    Erro(String),
}

const SCRIPT_ELEVAR: &str = r#"
try {
  $p = Start-Process -FilePath $env:LT_EXE -ArgumentList $env:LT_ARGS -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop
  Write-Output ('SAIDA:' + $p.ExitCode)
} catch {
  $e = $_.Exception
  $codigos = @($e.NativeErrorCode, $e.InnerException.NativeErrorCode)
  if ($codigos -contains 1223) { Write-Output 'CANCELADO' } else { Write-Output ('ERRO:' + $e.Message) }
}
"#;

/// Executa um programa pedindo permissão de administrador (UAC) e espera
/// terminar. `argumentos` já vem montado e conferido por quem chama.
pub fn executar_elevado(exe: &str, argumentos: &str) -> Elevado {
    match powershell(SCRIPT_ELEVAR, &[("LT_EXE", exe), ("LT_ARGS", argumentos)]) {
        Ok(saida) => interpretar_elevado(&String::from_utf8_lossy(&saida.stdout)),
        Err(e) => Elevado::Erro(e.to_string()),
    }
}

pub fn interpretar_elevado(texto: &str) -> Elevado {
    let linha = texto.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("");
    if linha == "CANCELADO" {
        Elevado::Cancelado
    } else if let Some(n) = linha.strip_prefix("SAIDA:") {
        n.trim().parse().map(Elevado::Saida).unwrap_or_else(|_| Elevado::Erro(linha.to_string()))
    } else if let Some(m) = linha.strip_prefix("ERRO:") {
        Elevado::Erro(m.trim().to_string())
    } else {
        Elevado::Erro(if linha.is_empty() { "sem resposta do Windows".into() } else { linha.to_string() })
    }
}

/// Abre uma pasta no Explorador de Arquivos (ou seleciona um arquivo).
pub fn abrir_no_explorer(caminho: &std::path::Path, selecionar: bool) {
    #[cfg(windows)]
    {
        let mut c = Command::new("explorer.exe");
        if selecionar {
            c.arg(format!("/select,{}", caminho.display()));
        } else {
            c.arg(caminho);
        }
        let _ = c.spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = (caminho, selecionar);
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn base64_igual_ao_padrao() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        // "a" em UTF-16LE
        assert_eq!(codificar_script("a"), "YQA=");
    }

    #[test]
    fn interpreta_resposta_da_elevacao() {
        assert_eq!(interpretar_elevado("SAIDA:0\r\n"), Elevado::Saida(0));
        assert_eq!(interpretar_elevado("\nSAIDA:1"), Elevado::Saida(1));
        assert_eq!(interpretar_elevado("CANCELADO\r\n"), Elevado::Cancelado);
        assert_eq!(interpretar_elevado("ERRO:arquivo não encontrado"), Elevado::Erro("arquivo não encontrado".into()));
        assert!(matches!(interpretar_elevado(""), Elevado::Erro(_)));
    }
}
