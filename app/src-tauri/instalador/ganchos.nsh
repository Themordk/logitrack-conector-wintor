; ============================================================
; CORE LogiTrack - Conector Winthor: ganchos do instalador NSIS
; (Tauri: bundle.windows.nsis.installerHooks)
;
; Instalação: para o serviço, copia os arquivos, importa a instalação manual
; da 0.4 (se houver), registra o serviço com conta própria, inicia e põe o
; aplicativo para abrir com o Windows (só o ícone).
;
; A configuração, a fila e os logs ficam em ProgramData. Atualizar ou
; desinstalar não apaga nada disso, a não ser que a pessoa marque a opção.
; ============================================================

!define LT_EXE_SERVICO "$INSTDIR\servico\conector.exe"
!define LT_SERVICO "LogiTrackConectorWinthor"
!define LT_CHAVE_RUN "Software\Microsoft\Windows\CurrentVersion\Run"
!define LT_NOME_RUN "CORE LogiTrack - Conector Winthor"
!define LT_PASTA_DADOS "CORE LogiTrack\Conector Winthor"

; A página "já instalado" pode rodar a desinstalação da versão anterior antes
; de instalar. A desinstalação herda esta variável e não apaga nada.
!define MUI_CUSTOMFUNCTION_GUIINIT LtMarcarInstalador
Function LtMarcarInstalador
  System::Call 'Kernel32::SetEnvironmentVariable(t "LT_INSTALADOR_ATUALIZANDO", t "1")'
FunctionEnd

; O net stop só volta depois de o serviço parar (até 60 s: termina o envio em andamento).
!macro LtPararServico
  ; O próprio conector insiste até parar (um pedido logo depois do início é recusado pelo Windows)
  ${If} ${FileExists} "${LT_EXE_SERVICO}"
    nsExec::ExecToLog '"${LT_EXE_SERVICO}" parar-servico'
    Pop $R0
  ${EndIf}
  nsExec::ExecToLog '"$SYSDIR\net.exe" stop ${LT_SERVICO}'
  Pop $R0
!macroend

!macro NSIS_HOOK_PREINSTALL
  Push $R0
  DetailPrint "Parando o conector, se estiver rodando"
  !insertmacro LtPararServico
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM conector.exe'
  Pop $R0
  Pop $R0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $R0
  Push $R1

  ; Registra antes de importar: a conta do serviço só existe depois do registro,
  ; e os segredos importados precisam ser liberados para ela.
  DetailPrint "Registrando o serviço"
  nsExec::ExecToStack '"${LT_EXE_SERVICO}" instalar-servico --sem-iniciar'
  Pop $R0
  Pop $R1
  DetailPrint "$R1"
  ${If} $R0 != 0
    ${IfNot} ${Silent}
      MessageBox MB_ICONEXCLAMATION|MB_OK "Os arquivos foram instalados, mas o serviço não foi registrado.$\n$\n$R1"
    ${EndIf}
    SetErrorLevel 3
  ${EndIf}

  DetailPrint "Procurando uma instalação manual da versão 0.4"
  nsExec::ExecToStack '"${LT_EXE_SERVICO}" importar-04'
  Pop $R0
  Pop $R1
  DetailPrint "$R1"
  ${If} $R0 != 0
    ${IfNot} ${Silent}
      MessageBox MB_ICONEXCLAMATION|MB_OK "A configuração da versão anterior não foi importada.$\n$\n$R1"
    ${EndIf}
    SetErrorLevel 5
  ${EndIf}

  DetailPrint "Iniciando o serviço"
  nsExec::ExecToStack '"${LT_EXE_SERVICO}" iniciar-servico'
  Pop $R0
  Pop $R1
  ${If} $R0 != 0
    DetailPrint "$R1"
    SetErrorLevel 4
  ${EndIf}

  DetailPrint "Configurando o ícone ao lado do relógio para abrir com o Windows"
  WriteRegStr HKLM "${LT_CHAVE_RUN}" "${LT_NOME_RUN}" '"$INSTDIR\${MAINBINARYNAME}.exe" --bandeja'

  Pop $R1
  Pop $R0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Push $R0
  Push $R1
  Push $R9

  DetailPrint "Removendo o serviço"
  ${If} ${FileExists} "${LT_EXE_SERVICO}"
    nsExec::ExecToLog '"${LT_EXE_SERVICO}" remover-servico'
    Pop $R0
  ${EndIf}
  ; Garantia, se o programa do serviço já não existir
  !insertmacro LtPararServico
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete ${LT_SERVICO}'
  Pop $R0
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM conector.exe'
  Pop $R0

  ReadEnvStr $R9 LT_INSTALADOR_ATUALIZANDO
  ${If} $UpdateMode <> 1
  ${AndIf} $R9 != "1"
    ReadEnvStr $R1 ProgramData
    Delete "$R1\${LT_PASTA_DADOS}\api-token"
    Delete "$R1\${LT_PASTA_DADOS}\api-token-admin"
    DeleteRegValue HKLM "${LT_CHAVE_RUN}" "${LT_NOME_RUN}"
  ${EndIf}

  Pop $R9
  Pop $R1
  Pop $R0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; "Remover também a configuração, a fila e os logs", marcado na confirmação
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    Push $R1
    ReadEnvStr $R1 ProgramData
    RMDir /r "$R1\${LT_PASTA_DADOS}"
    RMDir "$R1\CORE LogiTrack"
    Pop $R1
  ${EndIf}
!macroend
