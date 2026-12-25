//! CORE LogiTrack - Conector Winthor: aplicativo (janela + bandeja).
//! Quem integra é o serviço do Windows; este aplicativo só mostra o estado e
//! dá os comandos. Fechar a janela não para a integração.

mod bandeja;
mod caminhos;
mod comandos;
mod diagnostico;
mod estado;
mod servico;
mod sistema;

use tauri::{Manager, WindowEvent};

pub fn run() {
    // Aberto pelo início do Windows: só o ícone na bandeja, sem janela.
    let so_bandeja = std::env::args().any(|a| a == "--bandeja");

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Segunda cópia aberta: mostra a janela da primeira.
            bandeja::mostrar_janela(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            comandos::obter_status,
            comandos::obter_pendencias,
            comandos::listar_documentos,
            comandos::detalhar_documento,
            comandos::tentar_de_novo,
            comandos::resolver_pendencia,
            comandos::obter_conciliacao,
            comandos::salvar_planilha_conciliacao,
            comandos::rodar_rotina,
            comandos::iniciar_servico,
            comandos::abrir_pasta_logs,
            comandos::exportar_diagnostico,
            comandos::fazer_diagnostico,
            comandos::listar_acoes,
            comandos::ler_configuracao,
            comandos::testar_configuracao,
            comandos::salvar_configuracao,
            comandos::liberar_instant_client,
            comandos::salvar_material_ti,
        ])
        .on_window_event(|janela, evento| {
            if let WindowEvent::CloseRequested { api, .. } = evento {
                // Fechar a janela só esconde: o ícone continua ao lado do relógio.
                api.prevent_close();
                let _ = janela.hide();
            }
        })
        .setup(move |app| {
            bandeja::criar(app.handle())?;
            bandeja::iniciar_monitor(app.handle().clone());
            if !so_bandeja {
                if let Some(j) = app.get_webview_window("main") {
                    j.show()?;
                    j.set_focus()?;
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o aplicativo do conector");
}
