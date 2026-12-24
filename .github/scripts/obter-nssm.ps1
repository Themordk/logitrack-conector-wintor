# Coloca o nssm.exe de 64 bits em app/src-tauri/recursos. Primeiro pelo
# pacote do Chocolatey (versão 2.24-101, que corrige o início de serviços
# no Windows 10/11); se faltar, pelo site oficial.
$ErrorActionPreference = 'Stop'
$destino = 'app/src-tauri/recursos/nssm.exe'

function Eh64Bits([string]$arquivo) {
  $b = [IO.File]::ReadAllBytes($arquivo)
  $pe = [BitConverter]::ToInt32($b, 0x3C)
  return [BitConverter]::ToUInt16($b, $pe + 4) -eq 0x8664
}

function Procurar([string]$pasta) {
  if (-not (Test-Path $pasta)) { return $null }
  $todos = Get-ChildItem $pasta -Recurse -Filter nssm.exe -ErrorAction SilentlyContinue
  $todos | ForEach-Object { Write-Host "  $($_.FullName) ($($_.Length) bytes, 64 bits: $(Eh64Bits $_.FullName))" }
  return $todos | Where-Object { Eh64Bits $_.FullName } | Select-Object -First 1
}

choco install nssm --no-progress -y | Out-Null
Write-Host 'Pacote do Chocolatey:'
$nssm = Procurar 'C:\ProgramData\chocolatey\lib\nssm'

if (-not $nssm) {
  Write-Host 'Baixando do site oficial (nssm.cc)'
  $zip = Join-Path $env:RUNNER_TEMP 'nssm.zip'
  $ok = $false
  foreach ($url in @('https://nssm.cc/ci/nssm-2.24-101-g897c7ad.zip', 'https://nssm.cc/release/nssm-2.24.zip')) {
    for ($n = 1; $n -le 3 -and -not $ok; $n++) {
      try { Invoke-WebRequest -Uri $url -OutFile $zip -TimeoutSec 60; $ok = $true } catch { Write-Host "  tentativa $n em $url falhou: $($_.Exception.Message)"; Start-Sleep -Seconds 5 }
    }
    if ($ok) { break }
  }
  if (-not $ok) { throw 'não foi possível obter o NSSM' }
  $pasta = Join-Path $env:RUNNER_TEMP 'nssm'
  Expand-Archive $zip -DestinationPath $pasta -Force
  $nssm = Procurar $pasta
}

if (-not $nssm) { throw 'nssm.exe de 64 bits não encontrado' }
Copy-Item $nssm.FullName $destino -Force
Write-Host "NSSM: $($nssm.FullName)"
Write-Host "sha256: $((Get-FileHash $destino -Algorithm SHA256).Hash)"
