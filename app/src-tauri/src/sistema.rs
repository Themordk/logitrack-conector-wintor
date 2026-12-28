//! Programas do Windows chamados pelo aplicativo: sc.exe, explorer e o
//! pedido de permissão de administrador.

use std::process::Command;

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

/// Resultado de um programa executado com permissão de administrador.
#[derive(Debug, PartialEq, Eq)]
pub enum Elevado {
    Saida(i32),
    Cancelado,
    Erro(String),
}

/// Executa um programa pedindo permissão de administrador (UAC) e espera
/// terminar. `argumentos` já vem montado e conferido por quem chama.
/// Direto pela API do Windows: as edições "Lite" não têm PowerShell.
#[cfg(windows)]
pub fn executar_elevado(exe: &str, argumentos: &str) -> Elevado {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_CANCELLED, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE};
    use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SW_HIDE};

    let texto = |t: &str| -> Vec<u16> { t.encode_utf16().chain(std::iter::once(0)).collect() };
    let (verbo, arquivo, parametros) = (texto("runas"), texto(exe), texto(argumentos));
    let falha = |e: std::io::Error| Elevado::Erro(format!("O Windows não abriu a permissão de administrador: {e}"));

    // SAFETY: os textos terminam em zero e vivem até o fim da função; o processo é fechado antes de sair.
    unsafe {
        let com = CoInitializeEx(std::ptr::null(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32);
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
        info.hwnd = GetForegroundWindow();
        info.lpVerb = verbo.as_ptr();
        info.lpFile = arquivo.as_ptr();
        info.lpParameters = parametros.as_ptr();
        info.nShow = SW_HIDE;
        let abriu = ShellExecuteExW(&mut info) != 0;
        let erro = std::io::Error::last_os_error();
        if com >= 0 {
            CoUninitialize();
        }
        if !abriu {
            return if erro.raw_os_error() == Some(ERROR_CANCELLED as i32) { Elevado::Cancelado } else { falha(erro) };
        }
        if info.hProcess.is_null() {
            return Elevado::Erro("O Windows não informou o resultado do programa.".into());
        }
        let mut codigo: u32 = 0;
        let terminou = WaitForSingleObject(info.hProcess, INFINITE) == WAIT_OBJECT_0 && GetExitCodeProcess(info.hProcess, &mut codigo) != 0;
        let erro = std::io::Error::last_os_error();
        CloseHandle(info.hProcess);
        if terminou { Elevado::Saida(codigo as i32) } else { falha(erro) }
    }
}

#[cfg(not(windows))]
pub fn executar_elevado(_exe: &str, _argumentos: &str) -> Elevado {
    Elevado::Erro("Só funciona no Windows.".into())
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

    // O usuário do GitHub já é administrador: o Windows não mostra a pergunta.
    #[cfg(windows)]
    #[test]
    fn executa_como_administrador_sem_powershell() {
        let cmd = format!(r"{}\System32\cmd.exe", std::env::var("SystemRoot").unwrap());
        assert_eq!(executar_elevado(&cmd, "/c exit 7"), Elevado::Saida(7));
        assert_eq!(executar_elevado(&cmd, "/c exit 0"), Elevado::Saida(0));
        let Elevado::Erro(m) = executar_elevado(r"C:\pasta que nao existe\x.exe", "") else { panic!("deveria falhar") };
        assert!(m.starts_with("O Windows não abriu"), "{m}");
    }
}
