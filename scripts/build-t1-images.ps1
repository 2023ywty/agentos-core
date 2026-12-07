<#
.SYNOPSIS
  Build AgentOS Core v2.0-c T1 Docker sandbox images (agentos-t1-verifier:v1 / agentos-t1-dsh:v1).
.EXAMPLE
  .\scripts\build-t1-images.ps1 -Image all
  .\scripts\build-t1-images.ps1 -Image dsh -Registry https://registry.npmmirror.com -Wsl Ubuntu
#>
param(
  [ValidateSet('all', 'dsh', 'verifier')]
  [string]$Image = 'all',
  [string]$Wsl = '',
  [string]$Registry = 'https://registry.npmjs.org',
  [string]$DshVersion = '0.2.2-rc.5',
  [string]$NodeImage = 'node:24-bookworm-slim',
  [string]$AptMirror = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dockerDir = Join-Path $repoRoot 'docker'

if ($Wsl -and $Wsl -notmatch '^[A-Za-z0-9._-]{1,64}$') {
  Write-Error "Invalid WSL distro name: $Wsl"
  exit 1
}
if ($AptMirror -and $AptMirror -notmatch '^[A-Za-z0-9._-]+(?::\d+)?(?:/[A-Za-z0-9._/-]*)?$') {
  Write-Error "Invalid APT mirror host: $AptMirror"
  exit 1
}

function Convert-ToWslPath([string]$winPath) {
  $full = [System.IO.Path]::GetFullPath($winPath)
  if ($full -match '^([A-Za-z]):\\(.*)$') {
    $drive = $Matches[1].ToLowerInvariant()
    $rest = $Matches[2].Replace('\', '/')
    return "/mnt/$drive/$rest"
  }
  return $full.Replace('\', '/')
}

function Invoke-Docker([string[]]$DockerArgs) {
  if ($Wsl) {
    & wsl -d $Wsl -- docker @DockerArgs
  } else {
    & docker @DockerArgs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "docker $($DockerArgs[0]) failed with exit code $LASTEXITCODE"
  }
}

Write-Host 'Checking Docker engine health...' -ForegroundColor Cyan
$verOut = if ($Wsl) { & wsl -d $Wsl -- docker version --format '{{.Server.Version}}|{{.Server.Os}}' 2>&1 } else { & docker version --format '{{.Server.Version}}|{{.Server.Os}}' 2>&1 }
if ($LASTEXITCODE -ne 0) {
  Write-Error "Docker daemon is unavailable. Start Docker Desktop (Linux containers) or specify -Wsl <distro>.`n$verOut"
  exit 1
}
$verLine = ($verOut | Select-Object -First 1).ToString().Trim()
Write-Host "Docker server ready: $verLine" -ForegroundColor Green
if ($verLine -notmatch '\|linux$') {
  Write-Error "Expected Linux container engine, got: $verLine. Switch Docker Desktop to Linux containers."
  exit 1
}

$ctxPath = if ($Wsl) { Convert-ToWslPath $dockerDir } else { $dockerDir }

if ($Image -eq 'all' -or $Image -eq 'verifier') {
  $df = if ($Wsl) { Convert-ToWslPath (Join-Path $dockerDir 'Dockerfile.agentos-verifier') } else { Join-Path $dockerDir 'Dockerfile.agentos-verifier' }
  Write-Host "`nBuilding agentos-t1-verifier:v1 (base=$NodeImage)..." -ForegroundColor Cyan
  Invoke-Docker @('build', '-f', $df, '--build-arg', "NODE_IMAGE=$NodeImage", '--build-arg', "APT_MIRROR=$AptMirror", '-t', 'agentos-t1-verifier:v1', $ctxPath)
}

if ($Image -eq 'all' -or $Image -eq 'dsh') {
  $df = if ($Wsl) { Convert-ToWslPath (Join-Path $dockerDir 'Dockerfile.agentos-dsh') } else { Join-Path $dockerDir 'Dockerfile.agentos-dsh' }
  Write-Host "`nBuilding agentos-t1-dsh:v1 (base=$NodeImage, dsh=$DshVersion, registry=$Registry)..." -ForegroundColor Cyan
  Invoke-Docker @(
    'build', '-f', $df,
    '--build-arg', "NODE_IMAGE=$NodeImage",
    '--build-arg', "DSH_VERSION=$DshVersion",
    '--build-arg', "NPM_REGISTRY=$Registry",
    '--build-arg', "APT_MIRROR=$AptMirror",
    '-t', 'agentos-t1-dsh:v1',
    $ctxPath
  )
}

Write-Host "`nBuilt T1 images:" -ForegroundColor Green
Invoke-Docker @('images', '--filter', 'reference=agentos-t1-*', '--format', 'table {{.Repository}}:{{.Tag}}\t{{.Size}}\t{{.CreatedSince}}')
Write-Host "`nNext: run 'npm.cmd run agentos -- sandbox status' and 'npm.cmd run agentos -- harness probe dsh-v41-flash'" -ForegroundColor Yellow
