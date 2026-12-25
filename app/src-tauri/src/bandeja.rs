//! Ícone ao lado do relógio: cor conforme o estado, menu e avisos do
//! Windows quando algo para de funcionar (nunca a cada documento).

use crate::comandos;
use crate::estado::{self, Indicador, Nivel};
use serde_json::Value;
use std::sync::Mutex;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_notification::NotificationExt;

const ID: &str = "principal";

/// Itens do menu que mudam de texto.
pub struct ItensMenu {
    estado: MenuItem<Wry>,
}

fn icone(tema_escuro: bool, nivel: Nivel) -> Image<'static> {
    let bytes: &'static [u8] = match (tema_escuro, nivel) {
        (true, Nivel::Ok) => include_bytes!("../icons/bandeja/escura-ok.png"),
        (true, Nivel::Erro) => include_bytes!("../icons/bandeja/escura-erro.png"),
        (true, _) => include_bytes!("../icons/bandeja/escura-atencao.png"),
        (false, Nivel::Ok) => include_bytes!("../icons/bandeja/clara-ok.png"),
        (false, Nivel::Erro) => include_bytes!("../icons/bandeja/clara-erro.png"),
        (false, _) => include_bytes!("../icons/bandeja/clara-atencao.png"),
    };
    Image::from_bytes(bytes).expect("ícone da bandeja embutido")
}

/// Barra de tarefas escura (padrão do Windows 11): usa o símbolo claro.
fn barra_escura() -> bool {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let chave = winreg::RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        if let Ok(c) = chave {
            if let Ok(v) = c.get_value::<u32, _>("SystemUsesLightTheme") {
                return v == 0;
            }
        }
    }
    true
}

pub fn mostrar_janela(app: &AppHandle) {
    if let Some(j) = app.get_webview_window("main") {
        let _ = j.unminimize();
        let _ = j.show();
        let _ = j.set_focus();
    }
}

fn pedir(app: &AppHandle, pedido: &str) {
    mostrar_janela(app);
    let _ = app.emit_to("main", "pedido", pedido);
}

pub fn criar(app: &AppHandle) -> tauri::Result<()> {
    let nome = MenuItem::with_id(app, "nome", "CORE LogiTrack · Conector Winthor", false, None::<&str>)?;
    let estado = MenuItem::with_id(app, "estado", "Verificando", false, None::<&str>)?;
    let abrir = MenuItem::with_id(app, "abrir", "Abrir painel", true, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", "Abrir pasta de logs", true, None::<&str>)?;
    let sair = MenuItem::with_id(app, "sair", "Fechar o aplicativo (a integração continua)", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &nome,
            &estado,
            &PredefinedMenuItem::separator(app)?,
            &abrir,
            &logs,
            &PredefinedMenuItem::separator(app)?,
            &sair,
        ],
    )?;

    TrayIconBuilder::with_id(ID)
        .icon(icone(barra_escura(), Nivel::Atencao))
        .tooltip("CORE LogiTrack - Conector Winthor")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, evento| match evento.id.as_ref() {
            "abrir" => pedir(app, "painel"),
            "logs" => comandos::abrir_pasta_logs(),
            "sair" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|bandeja, evento| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = evento {
                pedir(bandeja.app_handle(), "painel");
            }
        })
        .build(app)?;

    app.manage(ItensMenu { estado });
    Ok(())
}

/// O que já foi avisado, para não repetir o mesmo aviso.
#[derive(Default)]
struct Memoria {
    primeira_leitura: bool,
    erro_seguido: u32,
    erro_avisado: bool,
    pendencias: u64,
}

fn avisar(app: &AppHandle, titulo: &str, texto: &str) {
    let _ = app.notification().builder().title(titulo).body(texto).show();
}

fn atualizar(app: &AppHandle, memoria: &Mutex<Memoria>, status: &Value) {
    let Ok(indicador) = serde_json::from_value::<Indicador>(status["indicador"].clone()) else {
        return;
    };

    if let Some(b) = app.tray_by_id(ID) {
        let _ = b.set_icon(Some(icone(barra_escura(), indicador.nivel)));
        let _ = b.set_tooltip(Some(estado::dica_bandeja(&indicador)));
    }
    if let Some(itens) = app.try_state::<ItensMenu>() {
        let _ = itens.estado.set_text(format!("{} · {}", indicador.titulo, resumo_curto(&indicador)));
    }

    let mut m = memoria.lock().unwrap_or_else(|e| e.into_inner());
    let pendencias = estado::itens_para_olhar(&status["conector"]);

    if !m.primeira_leitura {
        // Ao abrir o aplicativo não avisa o que já estava assim.
        m.primeira_leitura = true;
        m.erro_avisado = indicador.nivel == Nivel::Erro;
        m.pendencias = pendencias;
        return;
    }

    // Erro só depois de duas leituras seguidas (evita aviso em reinício rápido).
    if indicador.nivel == Nivel::Erro {
        m.erro_seguido += 1;
        if m.erro_seguido >= 2 && !m.erro_avisado {
            avisar(app, &indicador.titulo, &indicador.detalhe);
            m.erro_avisado = true;
        }
    } else {
        m.erro_seguido = 0;
        m.erro_avisado = false;
    }

    // Pendência nova: avisa uma vez, com o total.
    if pendencias > m.pendencias {
        let texto = if pendencias == 1 { "1 documento precisa de atenção.".to_string() } else { format!("{pendencias} documentos precisam de atenção.") };
        avisar(app, "Pendência no Conector Winthor", &format!("{texto} Abra o painel para ver o motivo."));
    }
    m.pendencias = pendencias;
}

fn resumo_curto(i: &Indicador) -> String {
    let d: String = i.detalhe.chars().take(48).collect();
    if i.detalhe.chars().count() > 48 { format!("{d}…") } else { d }
}

/// Lê o estado a cada 5 segundos, com a janela aberta ou fechada.
pub fn iniciar_monitor(app: AppHandle) {
    std::thread::spawn(move || {
        let memoria = Mutex::new(Memoria::default());
        let versao = app.package_info().version.to_string();
        loop {
            let status = comandos::ler_status(&versao);
            atualizar(&app, &memoria, &status);
            std::thread::sleep(Duration::from_secs(5));
        }
    });
}
