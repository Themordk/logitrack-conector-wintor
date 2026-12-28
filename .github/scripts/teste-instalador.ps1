# Instala o Setup em modo silencioso num Windows limpo e confere o que o cliente vai viver:
# serviço com conta própria, configuração, queda do processo, reinício do serviço, atualização
# por cima sem perder a fila, importação da 0.4 e desinstalação.
param([Parameter(Mandatory = $true)][string]$Setup)
$ErrorActionPreference = 'Stop'

$nome = 'LogiTrackConectorWinthor'
$produto = 'CORE LogiTrack - Conector Winthor'
$pasta = Join-Path $env:ProgramFiles $produto
$exe = Join-Path $pasta 'servico\conector.exe'
$app = Join-Path $pasta 'CORE-LogiTrack-Conector-Winthor.exe'
$dados = Join-Path $env:ProgramData 'CORE LogiTrack\Conector Winthor'
$token = Join-Path $dados 'api-token'
$config = Join-Path $dados 'config\conector.json'
$antiga = 'C:\LogiTrack\conector'

function Falhar([string]$texto) {
  Write-Host '--- logs do conector'
  Get-ChildItem (Join-Path $dados 'logs') -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "[$($_.Name)]"; Get-Content $_.FullName -Tail 30 }
  & sc.exe qc $nome; & sc.exe queryex $nome
  if ((Test-Path $exe) -and -not (Get-Service $nome -ErrorAction SilentlyContinue)) { Write-Host '--- registrando o serviço de novo, para ver o motivo'; & $exe instalar-servico }
  throw $texto
}
function Instalar([string]$descricao) {
  Write-Host "== $descricao"
  $p = Start-Process -FilePath $Setup -ArgumentList '/S' -Wait -PassThru
  if ($p.ExitCode -ne 0) { Falhar "$descricao terminou com código $($p.ExitCode)" }
}
function Status {
  $t = (Get-Content -Raw $token).Trim()
  return Invoke-RestMethod -Uri 'http://127.0.0.1:17895/v1/status' -Headers @{ 'X-LT-Token' = $t } -TimeoutSec 5
}
function Esperar([scriptblock]$condicao, [string]$oque, [int]$segundos = 90) {
  $fim = (Get-Date).AddSeconds($segundos)
  while ((Get-Date) -lt $fim) {
    try { $s = Status; if (& $condicao $s) { return $s } } catch { }
    Start-Sleep -Seconds 2
  }
  Falhar "não aconteceu em $segundos s: $oque"
}

# ---------- 0. Uma instalação manual da 0.4, como a do cliente ----------
New-Item -ItemType Directory -Force "$antiga\config" | Out-Null
'{ "name": "conector-logitrack-winthor", "version": "0.4.1" }' | Out-File -Encoding ascii "$antiga\package.json"
@'
{
  "ambiente": "homologacao",
  "api": { "urlBase": "http://127.0.0.1:9" },
  "oracle": { "connectString": "127.0.0.1:1/NADA", "usuario": "LOGITRACK_CONECTOR", "schema": "WINTHOR", "filial": "1" },
  "fila": { "arquivo": "dados/fila.db" }, "segredos": { "arquivo": "config/segredos.dat" }
}
'@ | Out-File -Encoding ascii "$antiga\config\conector.json"

# ---------- 1. Instalação ----------
Instalar 'Instalação em Windows limpo, com uma 0.4 no disco'
foreach ($f in @($app, $exe, (Join-Path $pasta 'servico\nssm.exe'), (Join-Path $pasta 'servico\sql\02_views_wms_clt.sql'), (Join-Path $pasta 'servico\conector.exemplo.json'), (Join-Path $pasta 'uninstall.exe'))) {
  if (-not (Test-Path $f)) { Falhar "arquivo não instalado: $f" }
}
if (-not (Test-Path $config)) { Falhar 'a configuração da 0.4 não foi importada' }
if (Test-Path "$antiga\config\conector.json") { Falhar 'a 0.4 continua ativa' }

$svc = Get-CimInstance Win32_Service -Filter "Name='$nome'"
Write-Host "Serviço: $($svc.DisplayName) · $($svc.State) · início $($svc.StartMode) · conta $($svc.StartName)"
if ($svc.StartMode -ne 'Auto') { Falhar 'o serviço deveria iniciar com o Windows' }
if ($svc.StartName -ne "NT SERVICE\$nome") { Falhar "conta inesperada: $($svc.StartName)" }
$s = Esperar { param($s) $s.fase -eq 'aguardando_configuracao' } 'interface local respondendo sem os segredos'
Write-Host "Sem segredos: $($s.mensagem)"

# Permissões: o usuário comum lê o código comum e mais nada
$aclToken = (icacls $token) -join ' '
$aclAdmin = (icacls (Join-Path $dados 'api-token-admin')) -join ' '
if ($aclToken -notmatch 'BUILTIN\\Users') { Falhar "o aplicativo não consegue ler o código: $aclToken" }
if ($aclAdmin -match 'BUILTIN\\Users|Everyone') { Falhar "código de administrador aberto a todos: $aclAdmin" }
if (((icacls (Join-Path $dados 'config')) -join ' ') -match 'BUILTIN\\Users') { Falhar 'a pasta config está aberta a todos' }

# ---------- 2. Assistente: a tela testa e prepara, o administrador confirma ----------
Write-Host '== Configurar pela interface local, como o aplicativo faz'
function Pedir([string]$rota, $corpo) {
  $t = (Get-Content -Raw $token).Trim()
  $json = ConvertTo-Json $corpo -Depth 6 -Compress
  $r = Invoke-WebRequest -UseBasicParsing -SkipHttpErrorCheck -Method Post -Uri "http://127.0.0.1:17895/v1/configuracao/$rota" -Headers @{ 'X-LT-Token' = $t } -Body $json -ContentType 'application/json' -TimeoutSec 150
  return $r.Content | ConvertFrom-Json
}
function Salvar($dados) {
  $r = Pedir 'preparar' @{ dados = $dados }
  if (-not $r.ok) { Falhar "o serviço não aceitou a configuração: $($r.mensagem)" }
  & $exe confirmar-configuracao --id $r.id
  if ($LASTEXITCODE -ne 0) { Falhar 'a confirmação do administrador falhou' }
}
$ora = @{ servidor = '127.0.0.1'; porta = 1; servico = 'NADA'; usuario = 'LOGITRACK_CONECTOR'; senha = 'senha-de-teste'; schema = 'WINTHOR'; filial = '1'; modoThick = $false; libDir = '' }
$dadosTela = @{ oracle = $ora; wms = @{ ambiente = 'homologacao'; urlBase = 'http://127.0.0.1:9'; chave = 'chave-de-teste'; proxy = '' }; modo = 'normal'; fuso = 'America/Sao_Paulo' }
$r = Pedir 'testar-oracle' @{ oracle = $ora }
Write-Host "Teste do Oracle: $($r.resultado.codigo) · $($r.resultado.mensagem)"
if ($r.resultado.codigo -ne 'SERVIDOR') { Falhar "o teste do Oracle deveria dizer que o servidor não respondeu: $(ConvertTo-Json $r -Depth 5)" }
if (-not (Pedir 'scripts' @{ esquema = 'WINTHOR'; filial = '1' }).ok) { Falhar 'os scripts do banco não foram gerados' }
Salvar $dadosTela
if (Select-String -Path (Join-Path $dados 'logs\*.log'), $config -Pattern 'senha-de-teste|chave-de-teste' -Quiet) { Falhar 'senha ou chave em texto aberto' }
$s = Esperar { param($s) $s.fase -eq 'rodando' } 'conector rodando com os segredos'
Write-Host "Rodando: ambiente $($s.ambiente), Oracle conectado: $($s.oracle.conectado)"
$fila = Join-Path $dados 'dados\fila.db'
if (-not (Test-Path $fila)) { Falhar 'a fila não foi criada' }
Esperar { param($s) $s.ultimaCopiaEm } 'cópia da fila' | Out-Null
if (-not (Get-ChildItem (Join-Path $dados 'copias') -Filter 'fila-*.db')) { Falhar 'a cópia da fila não foi criada' }

Write-Host '== Trocar o modo do Oracle reinicia o serviço sozinho'
$antes = (Status).iniciadoEm
$ora.senha = ''; $dadosTela.wms.chave = ''
$ora.modoThick = $true; $ora.libDir = 'C:\oracle\nao-existe'
if ((Pedir 'testar-oracle' @{ oracle = $ora }).codigo -ne 'PASTA_NAO_LIBERADA') { Falhar 'a pasta do Instant Client foi usada sem administrador' }
Salvar $dadosTela
Esperar { param($s) $s.fase -eq 'rodando' -and $s.iniciadoEm -ne $antes } 'reiniciar no modo Instant Client' | Out-Null
$ora.modoThick = $false; $ora.libDir = ''
$antes = (Status).iniciadoEm
Salvar $dadosTela
Esperar { param($s) $s.fase -eq 'rodando' -and $s.iniciadoEm -ne $antes } 'voltar ao modo direto' | Out-Null

# ---------- 3. Queda do processo e reinício do serviço ----------
Write-Host '== Processo derrubado'
$antes = (Status).iniciadoEm
Get-Process conector | Stop-Process -Force
Esperar { param($s) $s.fase -eq 'rodando' -and $s.iniciadoEm -ne $antes } 'voltar sozinho depois da queda' | Out-Null
Write-Host '== Serviço reiniciado'
$antes = (Status).iniciadoEm
Restart-Service $nome -Force
Esperar { param($s) $s.fase -eq 'rodando' -and $s.iniciadoEm -ne $antes } 'voltar depois do reinício' | Out-Null
if (-not (Select-String -Path (Join-Path $dados 'logs\conector-*.log') -Pattern 'servico.encerrando' -Quiet)) { Falhar 'o serviço foi derrubado em vez de encerrado com calma' }

# ---------- 4. Aplicativo ----------
Write-Host '== Aplicativo (só bandeja)'
$pApp = Start-Process -FilePath $app -ArgumentList '--bandeja' -PassThru
Start-Sleep -Seconds 10
if ($pApp.HasExited) { Falhar "o aplicativo fechou sozinho (código $($pApp.ExitCode))" }
$pDois = Start-Process -FilePath $app -PassThru
Start-Sleep -Seconds 5
if (-not $pDois.HasExited) { Stop-Process -Id $pDois.Id -Force; Falhar 'a segunda cópia do aplicativo deveria fechar' }
Stop-Process -Id $pApp.Id -Force

# ---------- 5. Atualização por cima ----------
$chaves = @($token, $config, (Join-Path $dados 'config\segredos.dat'), (Join-Path $dados 'config\fila.chave.dat'))
$antes = $chaves | ForEach-Object { (Get-FileHash $_).Hash }
$criada = (Get-Item $fila).CreationTimeUtc
Instalar 'Atualização por cima'
Esperar { param($s) $s.fase -eq 'rodando' } 'rodar depois da atualização' | Out-Null
$depois = $chaves | ForEach-Object { (Get-FileHash $_).Hash }
if (Compare-Object $antes $depois -SyncWindow 0) { Falhar 'a atualização mexeu na configuração, nos segredos ou na chave da fila' }
if ((Get-Item $fila).CreationTimeUtc -ne $criada) { Falhar 'a atualização trocou a fila' }

# ---------- 6. Desinstalação: tira o programa, guarda a configuração e a fila ----------
Write-Host '== Desinstalação'
$p = Start-Process -FilePath (Join-Path $pasta 'uninstall.exe') -ArgumentList '/S', "_?=$pasta" -Wait -PassThru
if ($p.ExitCode -ne 0) { Falhar "desinstalação terminou com código $($p.ExitCode)" }
Start-Sleep -Seconds 3
if (Get-Service -Name $nome -ErrorAction SilentlyContinue) { Falhar 'o serviço continua instalado' }
if (Test-Path $app) { Falhar 'o aplicativo continua instalado' }
if (Test-Path $token) { Falhar 'o código da interface local ficou para trás' }
if (-not (Test-Path $fila)) { Falhar 'a desinstalação apagou a fila sem ninguém pedir' }
Write-Host 'Instalação, configuração, queda, reinício, atualização e desinstalação conferidas.'
