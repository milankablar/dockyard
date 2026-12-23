$ErrorActionPreference = "Stop"

$DockyardHome = if ($env:DOCKYARD_HOME) { $env:DOCKYARD_HOME } else { Join-Path $HOME "dockyard" }
$HttpPort = if ($env:DOCKYARD_HTTP_PORT) { $env:DOCKYARD_HTTP_PORT } else { "8080" }
$ComposeUrl = if ($env:DOCKYARD_COMPOSE_URL) { $env:DOCKYARD_COMPOSE_URL } else { "https://raw.githubusercontent.com/milankablar/dockyard/main/deploy/compose.yaml" }

Write-Host "============================================================"
Write-Host "  Dockyard Installer (Windows Docker Desktop / WSL2)"
Write-Host "============================================================"

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Error "Docker is not installed. Please install Docker Desktop with WSL2 enabled first."
  exit 1
}

docker compose version | Out-Null

New-Item -ItemType Directory -Force -Path $DockyardHome | Out-Null
$ComposePath = Join-Path $DockyardHome "compose.yaml"

$LocalCompose = Join-Path $PSScriptRoot "compose.yaml"
if (Test-Path $LocalCompose) {
  Copy-Item $LocalCompose $ComposePath -Force
} else {
  Write-Host "Downloading compose.yaml into $DockyardHome..."
  Invoke-WebRequest -Uri $ComposeUrl -OutFile $ComposePath
}

Push-Location $DockyardHome
try {
  $env:DOCKYARD_HTTP_PORT = $HttpPort
  Write-Host "Pulling Dockyard images..."
  docker compose pull

  Write-Host "Starting Dockyard control plane..."
  docker compose up -d

  Write-Host "Waiting for Dockyard /healthz..."
  $Healthy = $false
  for ($i = 0; $i -lt 30; $i++) {
    try {
      $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$HttpPort/healthz" -Headers @{ Host = "hq.localhost" } -TimeoutSec 2
      if ($resp.StatusCode -eq 200) {
        $Healthy = $true
        break
      }
    } catch {
      Start-Sleep -Seconds 1
    }
  }

  if (-not $Healthy) {
    Write-Warning "Dockyard did not respond on http://127.0.0.1:$HttpPort/healthz within 30s."
    docker compose logs --tail=50
    exit 1
  }

  Write-Host ""
  Write-Host "Dockyard is up and healthy!"
  docker compose exec -T dockyard bun run /app/server.js --setup-token
  Write-Host ""
  Write-Host "Manage Dockyard from: $DockyardHome"
  Write-Host "  View logs:    docker compose logs -f"
  Write-Host "  Refresh link: docker exec dockyard bun run /app/server.js --setup-token"
} finally {
  Pop-Location
}
