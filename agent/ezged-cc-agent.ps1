#Requires -Version 3.0
<#
  EzGed ControlCenter - agent de supervision pour serveur EzGED.
  Lance par une tache planifiee (compte SYSTEM) toutes les minutes.
  Collecte l'etat du serveur et l'envoie en HTTPS a la console EzGed ControlCenter.
  Ne lit JAMAIS les secrets d'EzGED : seules quelques cles de instance.conf sont extraites.

  Usage manuel :
    powershell -ExecutionPolicy Bypass -File ezged-cc-agent.ps1 -DryRun -ForceInventory
#>
param(
  [string]$ConfigPath = (Join-Path $env:ProgramData 'EzGedControlCenter\config.json'),
  [switch]$ForceInventory,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$AgentVersion = '0.4.17'
$BaseDir = Split-Path -Parent $ConfigPath
$LogFile = Join-Path $BaseDir 'agent.log'
$StateFile = Join-Path $BaseDir 'state.json'

function Write-Log([string]$Message) {
  try {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) {
      Move-Item $LogFile "$LogFile.1" -Force
    }
    Add-Content -Path $LogFile -Value ("{0} {1}" -f (Get-Date -Format 's'), $Message) -Encoding UTF8
  } catch { }
  if ($DryRun) { Write-Host $Message }
}

# Execute un bloc et renvoie $Default en cas d'erreur, sans interrompre la collecte.
# Les echecs sont aussi remontes a la console (sante de l'agent) pour reperer un indicateur
# qui ne fonctionne pas sur une version de Windows.
$script:CollectErrors = New-Object System.Collections.ArrayList
function Invoke-Safe([string]$Name, [scriptblock]$Block, $Default = $null) {
  try { & $Block } catch {
    $msg = $_.Exception.Message
    Write-Log "WARN [$Name] $msg"
    if ($msg.Length -gt 200) { $msg = $msg.Substring(0, 200) }
    [void]$script:CollectErrors.Add([ordered]@{ name = $Name; error = $msg })
    $Default
  }
}
$script:Clock = [Diagnostics.Stopwatch]::StartNew()

function ConvertTo-IsoDate($Date) {
  if ($null -eq $Date) { return $null }
  return ([datetime]$Date).ToUniversalTime().ToString('o')
}

Add-Type -AssemblyName System.Security
function Unprotect-Secret([string]$Value) {
  if (-not $Value) { return $null }
  $bytes = [Security.Cryptography.ProtectedData]::Unprotect(
    [Convert]::FromBase64String($Value), $null, [Security.Cryptography.DataProtectionScope]::LocalMachine)
  return [Text.Encoding]::UTF8.GetString($bytes)
}

# ---------------------------------------------------------------- configuration
$cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
# Disques locaux, pour chercher l'installation et les dumps hors de C: (ex. D:\nchp, D:\dumps).
$FixedDrives = @(Invoke-Safe 'drives' { Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { $_.DeviceID } } @('C:'))
$Root = $cfg.nchpRoot
if (-not $Root) {
  $Root = $FixedDrives | ForEach-Object { "$_\nchp" } |
    Where-Object { Test-Path (Join-Path $_ 'etc\nchp\ezged\instance.conf') } | Select-Object -First 1
  if (-not $Root) { $Root = 'C:\nchp' }
}
$Services = if ($cfg.services) { @($cfg.services) } else { @('Apache2.4', 'EzGED', 'MySQL') }
# URL publique EzGED via Apache (optionnelle) : doit repondre 2xx/3xx/401/403.
$WebUrl = $cfg.httpUrl
# Dossiers de dumps : backupDir impose par la configuration, sinon recherche (voir Get-BackupState).
$BackupDirs = if ($cfg.backupDir) { @($cfg.backupDir) } else {
  @(Join-Path $Root 'save_dump'; Join-Path $Root 'save_dumps') + @($FixedDrives | ForEach-Object {
      # Chemin de destination du job EzGED "Sauvegarde de BDD" : souvent C:\save_dumps ou D:\dumps.
      "$_\nchp\save_dump"; "$_\nchp\save_dumps"; "$_\nchpdata\save_dump"; "$_\nchpdata\save_dumps"; "$_\nchpdata\dumps"
      "$_\save_dump"; "$_\save_dumps"; "$_\dumps"
    }) | Select-Object -Unique
}
# Files de traitement : spoolDir impose, sinon [dirs] spooldir de instance.conf, sinon chemin standard.
$SpoolDir = $cfg.spoolDir
$Queues = if ($cfg.queues) { @($cfg.queues) } else { @('enqueued', 'wait', 'ocr', 'convd', 'pdf2txt', 'ps2pdf') }
# Nom reel de chaque service surveille : EzGED 3.x installe Apache 2.2 (service "Apache2.2" ou "Apache2",
# dossier Apache22). Le service Apache est alors cherche par son executable httpd.exe, de preference sous $Root,
# et remonte sous le nom logique "Apache2.4" (champ service = nom reel) pour garder une seule regle cote console.
$script:ServiceReal = @{}
foreach ($n in $Services) { $script:ServiceReal[$n] = $n }
$ApacheRoot = $null
$apacheLogical = @($Services | Where-Object { $_ -like 'Apache*' })[0]
if ($apacheLogical) {
  $svcA = Invoke-Safe 'apache-service' {
    $exact = Get-CimInstance Win32_Service -Filter "Name='$apacheLogical'" -ErrorAction SilentlyContinue
    if ($exact) { $exact } else {
      $cands = @(Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'Apache*' -or $_.PathName -match 'httpd\.exe' })
      $under = @($cands | Where-Object { $_.PathName -and $_.PathName.Replace('"', '') -like "$Root\*" })
      if ($under.Count) { $under[0] } elseif ($cands.Count) { $cands[0] } else { $null }
    }
  }
  if ($svcA) {
    $script:ServiceReal[$apacheLogical] = [string]$svcA.Name
    if ($svcA.PathName -match '^\s*"?([^"]+?)\\bin\\httpd\.exe') { $ApacheRoot = $Matches[1] }
  }
}
if (-not $ApacheRoot -or -not (Test-Path (Join-Path $ApacheRoot 'bin\httpd.exe'))) {
  $ApacheRoot = @('Apache24', 'Apache22', 'Apache2', 'Apache') | ForEach-Object { Join-Path $Root $_ } |
    Where-Object { Test-Path (Join-Path $_ 'bin\httpd.exe') } | Select-Object -First 1
  if (-not $ApacheRoot) { $ApacheRoot = Join-Path $Root 'Apache24' }
}
$EzgedConf = Join-Path $Root 'etc\nchp\ezged\instance.conf'

$state = @{ lastInventory = $null; inventoryIntervalMin = 60; cache = @{}; cpuTimes = @{}; autoRestart = $false; downSince = @{}; autoTried = @{}; autoPending = @() }
if (Test-Path $StateFile) {
  $s = Invoke-Safe 'state' { Get-Content $StateFile -Raw | ConvertFrom-Json }
  if ($s) {
    $state.lastInventory = $s.lastInventory
    $state.inventoryAgent = $s.inventoryAgent
    if ($s.inventoryIntervalMin) { $state.inventoryIntervalMin = $s.inventoryIntervalMin }
    if ($s.docs) { $state.docs = $s.docs }
    if ($s.cache) { foreach ($p in $s.cache.PSObject.Properties) { $state.cache[$p.Name] = $p.Value } }
    if ($s.cpuTimes) { foreach ($p in $s.cpuTimes.PSObject.Properties) { $state.cpuTimes[$p.Name] = $p.Value } }
    # Redemarrage automatique (agent 0.4.9) : autorisation donnee par la console, service arrete depuis quand,
    # derniere tentative par service, resultats pas encore remontes.
    $state.autoRestart = ($s.autoRestart -eq $true)
    if ($s.downSince) { foreach ($p in $s.downSince.PSObject.Properties) { $state.downSince[$p.Name] = $p.Value } }
    if ($s.autoTried) { foreach ($p in $s.autoTried.PSObject.Properties) { $state.autoTried[$p.Name] = $p.Value } }
    if ($s.autoPending) { $state.autoPending = @($s.autoPending) }
  }
}

# Collectes moins urgentes : resultat garde dans state.json et renvoye tel quel entre deux calculs,
# pour alleger les vieux serveurs sans faire clignoter les alertes cote console.
function Get-Cached([string]$Name, [int]$Minutes, [scriptblock]$Block) {
  $c = $state.cache[$Name]
  if (-not $ForceInventory -and $c -and $c.at -and (((Get-Date) - [datetime]$c.at).TotalMinutes -lt $Minutes)) { return $c.value }
  $v = Invoke-Safe $Name $Block
  $state.cache[$Name] = @{ at = (Get-Date).ToString('o'); value = $v }
  return $v
}

# Age en heures recalcule a chaque envoi, la valeur en cache pouvant dater de plusieurs minutes.
function Get-AgeHours($IsoDate) {
  if (-not $IsoDate) { return $null }
  return [math]::Round(((Get-Date) - [datetime]$IsoDate).TotalHours, 1)
}

# ---------------------------------------------------------------- collecte rapide (chaque minute)
function Get-Metrics {
  $os = Get-CimInstance Win32_OperatingSystem
  $cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
  $disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
      $size = [double]$_.Size
      $free = [double]$_.FreeSpace
      [ordered]@{
        name    = $_.DeviceID
        sizeGB  = [math]::Round($size / 1GB, 1)
        freeGB  = [math]::Round($free / 1GB, 1)
        usedPct = if ($size -gt 0) { [math]::Round(100 * ($size - $free) / $size, 1) } else { 0 }
      }
    })
  $total = [double]$os.TotalVisibleMemorySize
  $freeMem = [double]$os.FreePhysicalMemory
  return [ordered]@{
    cpu         = [math]::Round([double]$cpu, 1)
    memUsedPct  = [math]::Round(100 * ($total - $freeMem) / $total, 1)
    memTotalMB  = [math]::Round($total / 1024)
    uptimeHours = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)
    disks       = $disks
  }
}

# Win32_Service plutot que Get-Service : StartType n'existe pas avec .NET < 4.6.1 (2008 R2),
# et on obtient le PID pour mesurer le processus.
$script:ServiceRows = @{}
function Get-ServiceStates {
  return @($Services | ForEach-Object {
      $name = $_
      $real = $script:ServiceReal[$name]
      $svc = Get-CimInstance Win32_Service -Filter "Name='$($real.Replace("'", "''"))'" -ErrorAction SilentlyContinue
      if ($svc) {
        $script:ServiceRows[$name] = $svc
        $row = [ordered]@{ name = $name; status = ($svc.State -replace ' ', ''); startType = $svc.StartMode }
        if ($real -ne $name) { $row.service = $real }
        $row
      } else { [ordered]@{ name = $name; status = 'NotFound' } }
    })
}

# Processus des services surveilles (httpd, mysqld, ezged...) : memoire, CPU, handles, depuis quand.
# Tous les processus du meme executable sont additionnes (Apache = parent + enfant qui travaille).
# CPU = temps processeur consomme depuis le rapport precedent / duree ecoulee / nombre de coeurs.
function Get-ProcessStates {
  $now = Get-Date
  $cores = [Environment]::ProcessorCount
  $newTimes = @{}
  $out = @()
  foreach ($name in $Services) {
    $svc = $script:ServiceRows[$name]
    if (-not $svc -or -not $svc.ProcessId) { continue }
    $main = Get-Process -Id $svc.ProcessId -ErrorAction SilentlyContinue
    if (-not $main) { continue }
    $procs = @(Get-Process -Name $main.ProcessName -ErrorAction SilentlyContinue)
    $cpuSec = 0.0
    foreach ($p in $procs) { try { $cpuSec += $p.TotalProcessorTime.TotalSeconds } catch { } }
    $key = "$name|$($svc.ProcessId)"
    $newTimes[$key] = @{ at = $now.ToString('o'); cpu = $cpuSec }
    $cpuPct = $null
    $prev = $state.cpuTimes[$key]
    if ($prev) {
      $elapsed = ($now - [datetime]$prev.at).TotalSeconds
      if ($elapsed -gt 5 -and $cpuSec -ge [double]$prev.cpu) {
        $cpuPct = [math]::Round(100 * ($cpuSec - [double]$prev.cpu) / $elapsed / $cores, 1)
      }
    }
    $started = $null
    try { $started = ConvertTo-IsoDate $main.StartTime } catch { }
    if (-not $started) {
      # StartTime peut etre refuse sur un processus systeme : Win32_Process le donne toujours.
      try { $started = ConvertTo-IsoDate (Get-CimInstance Win32_Process -Filter "ProcessId=$($svc.ProcessId)").CreationDate } catch { }
    }
    $out += [ordered]@{
      service   = $name
      name      = $main.ProcessName
      count     = $procs.Count
      memMB     = [math]::Round((($procs | Measure-Object WorkingSet64 -Sum).Sum) / 1MB)
      cpuPct    = $cpuPct
      handles   = ($procs | Measure-Object HandleCount -Sum).Sum
      threads   = ($procs | ForEach-Object { $_.Threads.Count } | Measure-Object -Sum).Sum
      startedAt = $started
    }
  }
  # Le PID fait partie de la cle : un redemarrage du service repart d'une mesure neuve.
  $state.cpuTimes = $newTimes
  return $out
}

# Strict : seuls 2xx/3xx/401/403 sont valides (page reellement servie).
# Sinon : toute reponse HTTP < 500 prouve que le processus ecoute (le serveur EzGED renvoie 404 sur /).
# -Local : test en boucle locale (127.0.0.1), sans suivre les redirections (souvent vers le nom public)
# et sans verifier le certificat, qui ne peut pas correspondre a 127.0.0.1.
function Test-Http([string]$Url, [switch]$Strict, [switch]$Local) {
  $code = $null; $err = $null
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    if ($Url.StartsWith('https')) {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls11 -bor [Net.SecurityProtocolType]::Tls
    }
    $req = [Net.HttpWebRequest]::Create($Url)
    $req.Timeout = 10000
    $req.AllowAutoRedirect = -not $Local
    if ($Local) { $req.ServerCertificateValidationCallback = { $true } }
    $resp = $req.GetResponse()
    $code = [int]$resp.StatusCode
    $resp.Close()
  } catch [Net.WebException] {
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode; $_.Exception.Response.Close() }
    else { $err = $_.Exception.Message }
  }
  $sw.Stop()
  if ($Strict) { $ok = ($null -ne $code) -and (($code -lt 400) -or ($code -eq 401) -or ($code -eq 403)) }
  else { $ok = ($null -ne $code) -and ($code -lt 500) }
  return [ordered]@{
    url    = $Url
    status = $code
    ms     = [int]$sw.ElapsedMilliseconds
    ok     = $ok
    error  = $err
  }
}

# Dump le plus recent parmi les dossiers candidats (dump_*.zip d'EzGED ou export SQL).
function Get-DumpSize($Item) {
  if (-not $Item) { return $null }
  if ($Item.PSIsContainer) { return [long](Get-ChildItem -Path $Item.FullName -File -Recurse -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum }
  return [long]$Item.Length
}

# Controle de lecture du dernier dump, sans le decompresser : archive zip lisible (repertoire central
# present, donc fichier non tronque) et sans entree vide ; export SQL termine par la ligne
# "-- Dump completed" de mysqldump ; dossier dump_* (un fichier par table) sans fichier vide ni
# export SQL interrompu. Verdict repris de state.json tant que le dump ne change pas (Get-BackupState).
function Test-SqlComplete([string]$Path) {
  $fs = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try {
    $len = [int][Math]::Min([long]4096, $fs.Length)
    [void]$fs.Seek(-$len, [IO.SeekOrigin]::End)
    $buf = New-Object byte[] $len
    $read = $fs.Read($buf, 0, $len)
    return ([Text.Encoding]::ASCII.GetString($buf, 0, $read) -match 'Dump completed')
  } finally { $fs.Close() }
}
function Test-DumpIntegrity($Item) {
  # Dump en cours d'ecriture : pas de verdict.
  if (((Get-Date) - $Item.LastWriteTime).TotalMinutes -lt 10) { return [ordered]@{ ok = $null; detail = 'dump en cours d''ecriture' } }
  $r = $null
  try {
    if ($Item.PSIsContainer) {
      $files = @(Get-ChildItem -Path $Item.FullName -File -Recurse -ErrorAction Stop)
      $empty = @($files | Where-Object { $_.Length -eq 0 })
      $sql = @($files | Where-Object { $_.Extension -eq '.sql' })
      $cut = @($sql | Where-Object { $_.Length -gt 0 -and -not (Test-SqlComplete $_.FullName) })
      if (-not $files.Count) { $r = [ordered]@{ ok = $false; detail = 'dossier vide' } }
      elseif ($empty.Count) { $r = [ordered]@{ ok = $false; detail = "$($empty.Count) fichier(s) vide(s) sur $($files.Count), ex. $($empty[0].Name)" } }
      elseif ($sql.Count -and $cut.Count -eq $sql.Count) { $r = [ordered]@{ ok = $null; detail = "$($files.Count) fichiers, fin d'export non verifiable" } }
      elseif ($cut.Count) { $r = [ordered]@{ ok = $false; detail = "$($cut.Count) export(s) SQL interrompu(s) sur $($sql.Count), ex. $($cut[0].Name)" } }
      else { $r = [ordered]@{ ok = $true; detail = "$($files.Count) fichiers" } }
    } elseif ($Item.Extension -eq '.zip') {
      Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
      $zip = [IO.Compression.ZipFile]::OpenRead($Item.FullName)
      try {
        $entries = @($zip.Entries | Where-Object { $_.Name })
        $empty = @($entries | Where-Object { $_.Length -eq 0 })
        $total = [long]($entries | Measure-Object Length -Sum).Sum
        if (-not $entries.Count) { $r = [ordered]@{ ok = $false; detail = 'archive vide' } }
        elseif ($empty.Count) { $r = [ordered]@{ ok = $false; detail = "$($empty.Count) fichier(s) vide(s) dans l'archive sur $($entries.Count), ex. $($empty[0].Name)" } }
        else { $r = [ordered]@{ ok = $true; detail = "$($entries.Count) fichier(s), $([math]::Round($total / 1MB)) Mo decompresses" } }
      } finally { $zip.Dispose() }
    } elseif ($Item.Extension -eq '.sql') {
      $r = if (Test-SqlComplete $Item.FullName) { [ordered]@{ ok = $true; detail = 'export SQL complet' } } else { [ordered]@{ ok = $false; detail = 'export SQL interrompu (pas de ligne "Dump completed")' } }
    } else {
      $r = [ordered]@{ ok = $null; detail = 'format non verifie' }
    }
  } catch {
    $ex = $_.Exception
    while ($ex.InnerException) { $ex = $ex.InnerException }
    $m = $ex.Message
    if ($Item.Extension -eq '.zip') { $r = [ordered]@{ ok = $false; detail = "archive illisible : $($m.Substring(0, [Math]::Min(150, $m.Length)))" } }
    else { $r = [ordered]@{ ok = $null; detail = "controle impossible : $($m.Substring(0, [Math]::Min(150, $m.Length)))" } }
  }
  return $r
}

function Get-BackupState {
  $existing = @($BackupDirs | Where-Object { Test-Path $_ -PathType Container })
  # Fichier dump (zip, sql...) ou, job en singlefile = 0, dossier dump_* contenant un fichier par table.
  # Les deux plus recents : le precedent sert a detecter un dump anormalement petit (tronque, base vide).
  $recent = @($existing | ForEach-Object {
      Get-ChildItem -Path $_ -ErrorAction SilentlyContinue |
        Where-Object {
          ($_.PSIsContainer -and $_.Name -match '^dump') -or
          (-not $_.PSIsContainer -and ($_.Name -match '^dump.*\.(zip|7z|gz|sql)$' -or $_.Name -match '\.sql(\.(gz|zip|7z))?$'))
        }
    } | Sort-Object LastWriteTime -Descending | Select-Object -First 2)
  $last = if ($recent.Count) { $recent[0] } else { $null }
  $size = Get-DumpSize $last
  $prevSize = if ($recent.Count -gt 1) { Get-DumpSize $recent[1] } else { $null }
  # Controle d'integrite refait seulement quand le dernier dump change.
  $integrity = $null
  if ($last) {
    $prev = if ($state.cache['backup']) { $state.cache['backup'].value } else { $null }
    if ($prev -and $prev.integrity -and $null -ne $prev.integrity.ok -and $prev.lastFile -eq $last.Name -and
        $prev.lastAt -eq (ConvertTo-IsoDate $last.LastWriteTime)) { $integrity = $prev.integrity }
    else { $integrity = Test-DumpIntegrity $last }
  }
  if ($last -and $last.PSIsContainer) { $dir = $last.Parent.FullName }
  elseif ($last) { $dir = $last.DirectoryName } elseif ($existing.Count) { $dir = $existing -join ', ' }
  else { $dir = ($BackupDirs | Select-Object -First 2) -join ', ' }
  return [ordered]@{
    dir       = $dir
    integrity = $integrity
    lastFile  = if ($last) { $last.Name } else { $null }
    lastAt    = if ($last) { ConvertTo-IsoDate $last.LastWriteTime } else { $null }
    sizeBytes = $size
    prevSizeBytes = $prevSize
    ageHours  = if ($last) { [math]::Round(((Get-Date) - $last.LastWriteTime).TotalHours, 1) } else { $null }
  }
}

# Veeam Agent for Windows (optionnel) : service, version et resultat des taches lus dans le
# journal 'Veeam Agent' (110 = tache demarree, 190 = tache terminee avec Success/Warning/Failed).
# Renvoie $null si Veeam n'est pas installe.
# Identifiant TeamViewer, lu dans le registre (installation 32 ou 64 bits, ou sous-cle VersionN des
# anciennes versions). Sert au bouton de prise en main de la console.
function Get-TeamViewerId {
  foreach ($root in 'HKLM:\SOFTWARE\WOW6432Node\TeamViewer', 'HKLM:\SOFTWARE\TeamViewer') {
    if (-not (Test-Path $root)) { continue }
    $keys = @(Get-Item $root) + @(Get-ChildItem $root -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^Version\d+$' })
    foreach ($k in $keys) {
      $id = (Get-ItemProperty -Path $k.PSPath -Name ClientID -ErrorAction SilentlyContinue).ClientID
      if ($id) { return [string]$id }
    }
  }
  return $null
}

function Get-VeeamState {
  $svc = Get-Service -Name 'VeeamEndpointBackupSvc' -ErrorAction SilentlyContinue
  if (-not $svc) { return $null }
  $version = $null
  try {
    $path = (Get-CimInstance Win32_Service -Filter "Name='VeeamEndpointBackupSvc'").PathName
    if ($path -match '^"([^"]+)"' -or $path -match '^(\S+)') { $version = (Get-Item $Matches[1]).VersionInfo.ProductVersion }
  } catch { }
  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Veeam Agent'; Id = 110, 190 } -MaxEvents 200 -ErrorAction SilentlyContinue)
  $last = $null; $lastOk = $null; $job = $null; $result = $null; $details = $null
  foreach ($e in $events) {
    if ($e.Id -ne 190) { continue }
    $msg = [string]$e.Message
    $r = if ($msg -match 'finished with (\w+)') { $Matches[1] }
         elseif ($e.Level -eq 2) { 'Failed' } elseif ($e.Level -eq 3) { 'Warning' } else { 'Success' }
    if (-not $last) {
      $last = $e; $result = $r
      if ($msg -match "Veeam Agent '([^']+)'") { $job = $Matches[1] }
      if ($msg -match 'Job details:\s*(.+)') { $details = $Matches[1].Trim() }
      if ($details -and $details.Length -gt 300) { $details = $details.Substring(0, 300) }
    }
    # Warning : point de restauration cree malgre un avertissement, compte comme sauvegarde valide.
    if ($r -eq 'Success' -or $r -eq 'Warning') { $lastOk = $e; break }
  }
  # Tache en cours si le dernier evenement est un demarrage.
  $running = ($events.Count -gt 0) -and ($events[0].Id -eq 110)
  return [ordered]@{
    service    = $svc.Status.ToString()
    version    = $version
    job        = $job
    lastResult = $result
    lastAt     = if ($last) { ConvertTo-IsoDate $last.TimeCreated } else { $null }
    details    = $details
    lastOkAt   = if ($lastOk) { ConvertTo-IsoDate $lastOk.TimeCreated } else { $null }
    okAgeHours = if ($lastOk) { [math]::Round(((Get-Date) - $lastOk.TimeCreated).TotalHours, 1) } else { $null }
    running    = $running
    runningSince = if ($running) { ConvertTo-IsoDate $events[0].TimeCreated } else { $null }
  }
}

# Journal Systeme des dernieres 24 h : signes avant-coureurs de panne materielle ou d'instabilite.
#   EventLog 6008 = arret inattendu ; WER-SystemErrorReporting 1001 = ecran bleu (BugCheck) ;
#   disk 7/11/51/153/157 = secteur defectueux, erreur du controleur, erreur de pagination, nouvelle tentative d'E/S, disque retire ;
#   Ntfs 55/98/137 = corruption du systeme de fichiers.
function Get-EventHealth {
  $since = (Get-Date).AddHours(-24)
  # Niveaux 1-3 seulement (critique, erreur, avertissement) : Ntfs 98 existe aussi en information ("volume sain").
  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 6008, 1001, 7, 11, 51, 153, 157, 55, 98, 137; Level = 1, 2, 3; StartTime = $since } -MaxEvents 500 -ErrorAction SilentlyContinue)
  $kinds = @{ shutdown = 0; bugcheck = 0; disk = 0; ntfs = 0 }
  $last = @()
  foreach ($e in $events) {
    $p = [string]$e.ProviderName
    $kind = $null
    if ($e.Id -eq 6008 -and $p -eq 'EventLog') { $kind = 'shutdown' }
    elseif ($e.Id -eq 1001 -and $p -match 'WER-SystemErrorReporting|BugCheck') { $kind = 'bugcheck' }
    elseif ($p -eq 'disk' -and $e.Id -in 7, 11, 51, 153, 157) { $kind = 'disk' }
    elseif ($p -match 'Ntfs' -and $e.Id -in 55, 98, 137) { $kind = 'ntfs' }
    if (-not $kind) { continue }
    $kinds[$kind]++
    if ($last.Count -lt 5) {
      $msg = ([string]$e.Message -split "`r?`n")[0]
      if ($msg.Length -gt 160) { $msg = $msg.Substring(0, 160) }
      $last += [ordered]@{ at = ConvertTo-IsoDate $e.TimeCreated; kind = $kind; source = $p; id = $e.Id; message = $msg }
    }
  }
  # Erreurs disque sur 30 jours, par disque (\Device\HarddiskN = numero Get-Disk) : un disque USB de
  # sauvegarde branche par intermittence ou une degradation lente echappent a la fenetre de 24 h.
  $disks = @()
  $since30 = (Get-Date).AddDays(-30)
  # Get-Disk absent avant Windows 2012 : present reste alors inconnu.
  $present = $null
  try { $present = @(Get-Disk -ErrorAction Stop | ForEach-Object { [int]$_.Number }) } catch { }
  $diskEvents = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'disk'; Id = 7, 11, 51, 153, 157; Level = 1, 2, 3; StartTime = $since30 } -MaxEvents 3000 -ErrorAction SilentlyContinue)
  $byDisk = @{}
  foreach ($e in $diskEvents) {
    # \Device\HarddiskN (disk 7, 11, 51) ou "pour le disque N" / "for Disk N" (disk 153, 157).
    $n = if ([string]$e.Message -match 'Harddisk(\d+)') { [int]$Matches[1] } elseif ([string]$e.Message -match '\b(?:disque|disk) (\d+)\b') { [int]$Matches[1] } else { -1 }
    if (-not $byDisk.ContainsKey($n)) { $byDisk[$n] = [ordered]@{ count = 0; count24h = 0; badBlocks = 0; lastAt = $null; firstAt = $null } }
    $d = $byDisk[$n]
    $d.count++
    if ($e.TimeCreated -ge $since) { $d.count24h++ }
    if ($e.Id -eq 7) { $d.badBlocks++ }
    if (-not $d.lastAt -or $e.TimeCreated -gt $d.lastAt) { $d.lastAt = $e.TimeCreated }
    if (-not $d.firstAt -or $e.TimeCreated -lt $d.firstAt) { $d.firstAt = $e.TimeCreated }
  }
  foreach ($n in ($byDisk.Keys | Sort-Object)) {
    $d = $byDisk[$n]
    $disks += [ordered]@{
      disk      = if ($n -ge 0) { "Harddisk$n" } else { 'inconnu' }
      present   = if ($n -ge 0 -and $null -ne $present) { $present -contains $n } else { $null }
      count     = $d.count
      count24h  = $d.count24h
      badBlocks = $d.badBlocks
      firstAt   = ConvertTo-IsoDate $d.firstAt
      lastAt    = ConvertTo-IsoDate $d.lastAt
    }
  }
  return [ordered]@{
    hours     = 24
    shutdowns = $kinds.shutdown
    bugchecks = $kinds.bugcheck
    diskErrors = $kinds.disk
    ntfsErrors = $kinds.ntfs
    last      = $last
    disks     = $disks
  }
}

# Cause reelle des arrets d'Apache, EzGED et MySQL, lue dans les journaux Windows (24 h, 30 plus recents) :
#   Systeme, Service Control Manager : 7031/7034 arret brutal, 7023/7024 arret sur erreur,
#     7000/7001/7009/7011/7022 echec du demarrage, 7036 arrete/demarre, 7040 type de demarrage modifie ;
#   Systeme : User32 1074 redemarrage ou arret demande (par qui, pourquoi), EventLog 6008 arret inattendu ;
#   Application : Application Error 1000 / Application Hang 1002 sur l'executable du service,
#     erreurs ecrites par le service lui-meme (source MySQL, MariaDB, Apache...).
function Get-ServiceEvents {
  $since = (Get-Date).AddHours(-24)
  # Nom du service, nom affiche et executable, pour reconnaitre le service dans chaque evenement.
  $known = @($Services | ForEach-Object {
      $svc = $script:ServiceRows[$_]
      $exe = $null
      if ($svc -and $svc.PathName -match '([^\\/"]+\.exe)') { $exe = $Matches[1].ToLower() }
      [pscustomobject]@{ name = $_; real = $script:ServiceReal[$_]; display = if ($svc) { [string]$svc.DisplayName } else { $_ }; exe = $exe }
    })
  $byText = {
    param([string]$Text)
    if (-not $Text) { return $null }
    foreach ($k in $known) { if ($Text -eq $k.name -or $Text -eq $k.real -or $Text -eq $k.display) { return $k.name } }
    return $null
  }
  $firstLine = {
    param($E)
    $m = [string]$E.Message
    if (-not $m) { $m = (@($E.Properties | ForEach-Object { [string]$_.Value }) -join ' ') }
    # Lignes vides et parametres non remplis (%2: %3) ecartes.
    $lines = @(($m -split "`r?`n") | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -notmatch '^(%\d+[:\s]*)+$' })
    # Trace Python (service EzGED) : la cause est la derniere ligne, celle de l'exception.
    $m = if ($m -match 'Traceback' -and $lines.Count -gt 2) { "$($lines[0]) $($lines[-1])" } else { ($lines | Select-Object -First 2) -join ' ' }
    if ($m.Length -gt 300) { $m = $m.Substring(0, 300) }
    return $m.Trim()
  }
  $out = @()

  $sys = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 7031, 7034, 7023, 7024, 7000, 7001, 7009, 7011, 7022, 7036, 7040, 1074, 6008; StartTime = $since } -MaxEvents 500 -ErrorAction SilentlyContinue)
  foreach ($e in $sys) {
    $p = [string]$e.ProviderName
    $kind = $null; $svcName = $null
    if ($p -eq 'Service Control Manager') {
      $param1 = if ($e.Properties.Count) { [string]$e.Properties[0].Value } else { '' }
      $svcName = & $byText $param1
      if (-not $svcName) {
        # 7036 et d'autres portent aussi le nom court du service en binaire (UTF-16).
        try {
          $bin = ([xml]$e.ToXml()).Event.EventData.Binary
          if ($bin) {
            $bytes = for ($i = 0; $i -lt $bin.Length - 1; $i += 2) { [Convert]::ToByte($bin.Substring($i, 2), 16) }
            $svcName = & $byText (([Text.Encoding]::Unicode.GetString([byte[]]$bytes)).Trim([char]0))
          }
        } catch { }
      }
      if (-not $svcName) { continue }
      switch ($e.Id) {
        { $_ -in 7031, 7034 } { $kind = 'crash' }
        { $_ -in 7023, 7024 } { $kind = 'error' }
        { $_ -in 7000, 7001, 7009, 7011, 7022 } { $kind = 'startFail' }
        7040 { $kind = 'startType' }
        7036 {
          # Etat dans la langue du systeme : arrete / stopped / beendet...
          $st = if ($e.Properties.Count -gt 1) { [string]$e.Properties[1].Value } else { '' }
          $kind = if ($st -match 'stop|arr[^ ]*t|beendet|angehalten') { 'stopped' } else { 'started' }
        }
      }
    }
    elseif ($p -eq 'User32' -and $e.Id -eq 1074) { $kind = 'restart' }
    elseif ($p -eq 'EventLog' -and $e.Id -eq 6008) { $kind = 'shutdown' }
    if (-not $kind) { continue }
    $user = $null
    try { if ($e.UserId) { $user = $e.UserId.Translate([Security.Principal.NTAccount]).Value } } catch { $user = [string]$e.UserId }
    $out += [ordered]@{ at = ConvertTo-IsoDate $e.TimeCreated; service = $svcName; kind = $kind; source = $p; id = $e.Id; user = $user; message = (& $firstLine $e) }
  }

  # Journal Application : plantage de l'executable du service, erreurs ecrites par le service.
  $app = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 1, 2; StartTime = $since } -MaxEvents 400 -ErrorAction SilentlyContinue)
  foreach ($e in $app) {
    $p = [string]$e.ProviderName
    $kind = $null; $svcName = $null
    if (($p -eq 'Application Error' -and $e.Id -eq 1000) -or ($p -eq 'Application Hang' -and $e.Id -eq 1002)) {
      $exe = if ($e.Properties.Count) { ([string]$e.Properties[0].Value).ToLower() } else { '' }
      $k = $known | Where-Object { $_.exe -and $_.exe -eq $exe } | Select-Object -First 1
      if ($k) { $svcName = $k.name; $kind = 'appCrash' }
    }
    else {
      $k = $known | Where-Object { $p -eq $_.name -or $p -eq $_.display -or ($_.name -eq 'MySQL' -and $p -match '^(MySQL|MariaDB)') -or ($_.name -like 'Apache*' -and $p -match '^Apache') } | Select-Object -First 1
      if ($k) { $svcName = $k.name; $kind = 'appError' }
    }
    if (-not $kind) { continue }
    $msg = & $firstLine $e
    # Avertissement de demarrage d'Apache sans consequence (ServerName absent), ecrit en erreur a chaque demarrage.
    if ($kind -eq 'appError' -and $msg -match "Could not reliably determine the server's fully qualified domain name|AH00558") { continue }
    $out += [ordered]@{ at = ConvertTo-IsoDate $e.TimeCreated; service = $svcName; kind = $kind; source = $p; id = $e.Id; user = $null; message = $msg }
  }
  return @($out | Sort-Object { $_.at } -Descending | Select-Object -First 30)
}

# Sante des disques physiques : prediction de panne SMART (root\wmi) et, a partir de 2012,
# etat du sous-systeme de stockage (Get-PhysicalDisk). Derriere un controleur RAID ou dans une VM,
# SMART n'est souvent pas expose : le disque apparait alors sans prediction.
function Get-DiskHealth {
  $smart = @{}
  try {
    Get-CimInstance -Namespace root\wmi -ClassName MSStorageDriver_FailurePredictStatus -ErrorAction Stop |
      ForEach-Object { $smart[($_.InstanceName -replace '_\d+$', '').ToUpper()] = [bool]$_.PredictFailure }
  } catch { }
  $phys = @{}
  if (Get-Command Get-PhysicalDisk -ErrorAction SilentlyContinue) {
    try {
      foreach ($pd in @(Get-PhysicalDisk -ErrorAction Stop)) {
        # Compteurs de fiabilite (heures de fonctionnement, temperature, usure SSD) : souvent absents
        # derriere un controleur RAID ou dans une VM.
        $rc = $null
        try { $rc = $pd | Get-StorageReliabilityCounter -ErrorAction Stop } catch { }
        $phys[[string]$pd.DeviceId] = [ordered]@{
          health      = [string]$pd.HealthStatus
          operational = [string]($pd.OperationalStatus -join ',')
          busType     = [string]$pd.BusType
          mediaType   = [string]$pd.MediaType
          serial      = ([string]$pd.SerialNumber).Trim()
          hours       = if ($rc -and $rc.PowerOnHours) { [int]$rc.PowerOnHours } else { $null }
          tempC       = if ($rc -and $rc.Temperature) { [int]$rc.Temperature } else { $null }
          wear        = if ($rc -and $null -ne $rc.Wear) { [int]$rc.Wear } else { $null }
        }
      }
    } catch { }
  }
  return @(Get-CimInstance Win32_DiskDrive | ForEach-Object {
      $pnp = ([string]$_.PNPDeviceID).ToUpper()
      $predict = $null
      foreach ($k in $smart.Keys) { if ($k -like "*$pnp*" -or $pnp -like "*$k*") { $predict = $smart[$k] } }
      $p = $phys[[string]$_.Index]
      [ordered]@{
        model          = ([string]$_.Model).Trim()
        sizeGB         = [math]::Round([double]$_.Size / 1GB)
        status         = [string]$_.Status
        predictFailure = $predict
        health         = if ($p) { $p.health } else { $null }
        operational    = if ($p) { $p.operational } else { $null }
        index          = [int]$_.Index
        serial         = if ($p -and $p.serial) { $p.serial } else { ([string]$_.SerialNumber).Trim() }
        busType        = if ($p) { $p.busType } else { $null }
        mediaType      = if ($p) { $p.mediaType } else { $null }
        powerOnHours   = if ($p) { $p.hours } else { $null }
        temperatureC   = if ($p) { $p.tempC } else { $null }
        wear           = if ($p) { $p.wear } else { $null }
      }
    })
}

# RAID : controleurs (Win32_SCSIController), disques virtuels Storage Spaces, et erreurs des pilotes
# RAID courants dans le journal Systeme sur 7 jours (MegaRAID/PERC, Intel RST, HPE Smart Array,
# Microsemi, Adaptec, LSI). L'etat detaille d'une grappe materielle n'est lisible qu'avec l'outil du
# constructeur : un disque sorti de la grappe se voit ici par les erreurs de son pilote.
$RaidProviderPattern = '^(megasas|megasr|percsas|iaStor|RstMwService|arcsas|HpCISSs|HpSAMD|SmartPqi|LSI_SAS|MR_MONITOR|mraid|dmio)'
function Get-RaidState {
  $controllers = @(Get-CimInstance Win32_SCSIController -ErrorAction SilentlyContinue |
      Where-Object { ([string]$_.Name) -match 'RAID|PERC|Smart Array|MegaSR|Rapid Storage|RSTe|SmartRAID' } |
      ForEach-Object { [ordered]@{ name = ([string]$_.Name).Trim(); status = [string]$_.Status; driver = [string]$_.DriverName } })
  $vdisks = @()
  if (Get-Command Get-VirtualDisk -ErrorAction SilentlyContinue) {
    try {
      $vdisks = @(Get-VirtualDisk -ErrorAction Stop | ForEach-Object {
          [ordered]@{
            name        = [string]$_.FriendlyName
            resiliency  = [string]$_.ResiliencySettingName
            health      = [string]$_.HealthStatus
            operational = [string]($_.OperationalStatus -join ',')
          }
        })
    } catch { }
  }
  $since = (Get-Date).AddDays(-7)
  $events = @()
  try {
    $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = 1, 2; StartTime = $since } -ErrorAction Stop |
        Where-Object { $_.ProviderName -match $RaidProviderPattern })
  } catch { }
  $last = $events | Select-Object -First 1
  $msg = $null
  if ($last) { try { $msg = (([string]$last.Message) -split "`r?`n")[0] } catch { } }
  return [ordered]@{
    controllers  = $controllers
    virtualDisks = $vdisks
    errors7d     = $events.Count
    errors24h    = @($events | Where-Object { $_.TimeCreated -gt (Get-Date).AddHours(-24) }).Count
    lastAt       = if ($last) { ConvertTo-IsoDate $last.TimeCreated } else { $null }
    lastSource   = if ($last) { "$($last.ProviderName) $($last.Id)" } else { $null }
    lastMessage  = if ($msg) { $msg.Substring(0, [Math]::Min(200, $msg.Length)) } else { $null }
  }
}

# Fin d'un fichier texte (les journaux peuvent depasser le gigaoctet) : derniers $Bytes octets.
function Read-FileTail([string]$Path, [int]$Bytes = 1MB) {
  $fs = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try {
    $len = [int][Math]::Min([long]$Bytes, $fs.Length)
    [void]$fs.Seek(-$len, [IO.SeekOrigin]::End)
    $buf = New-Object byte[] $len
    $read = $fs.Read($buf, 0, $len)
    return ([Text.Encoding]::UTF8.GetString($buf, 0, $read) -split "`r?`n")
  } finally { $fs.Close() }
}

# Erreurs des dernieres 24 h dans le journal d'erreurs d'Apache et dans celui de MariaDB.
function Get-LogErrors {
  $since = (Get-Date).AddHours(-24)
  $inv = [Globalization.CultureInfo]::InvariantCulture
  $result = [ordered]@{}

  # Apache : [Wed Nov 18 14:00:00.123456 2026] [module:error] ...
  $apacheLog = Join-Path $ApacheRoot 'logs\error.log'
  if (Test-Path $apacheLog) {
    $count = 0; $lastLine = $null; $lastAt = $null
    foreach ($line in (Read-FileTail $apacheLog)) {
      if ($line -notmatch '^\[(\w{3} \w{3} \d{2} \d{2}:\d{2}:\d{2})(?:\.\d+)? (\d{4})\] \[[^\]]*:(error|crit|alert|emerg)\]') { continue }
      $at = [datetime]::MinValue
      if (-not [datetime]::TryParseExact("$($Matches[1]) $($Matches[2])", 'ddd MMM dd HH:mm:ss yyyy', $inv, 'AllowWhiteSpaces', [ref]$at)) { continue }
      if ($at -lt $since) { continue }
      $count++; $lastLine = $line; $lastAt = $at
    }
    if ($lastLine -and $lastLine.Length -gt 200) { $lastLine = $lastLine.Substring(0, 200) }
    $result.apache = [ordered]@{ file = $apacheLog; errors = $count; lastAt = ConvertTo-IsoDate $lastAt; last = $lastLine }
  }

  # MariaDB : 2026-11-18 14:00:00 0 [ERROR] ...  (fichier <hote>.err du dossier data)
  $MariaDbCriticalPattern = 'corrupt|failed read|marked as crashed|Assertion failure|Operating system error|Tablespace .* (is )?missing'
  $err = Get-ChildItem -Path (Join-Path $Root 'mysql\data') -Filter '*.err' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($err) {
    $count = 0; $lastLine = $null; $lastAt = $null
    # Erreurs graves (corruption, lecture disque en échec, table plantée) : comptées à part
    # pour qu'une erreur bénigne plus récente ne les masque pas.
    $critCount = 0; $critLine = $null
    foreach ($line in (Read-FileTail $err.FullName)) {
      if ($line -notmatch '^(\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}:\d{2}).*\[ERROR\]') { continue }
      $at = [datetime]::MinValue
      if (-not [datetime]::TryParse($Matches[1], $inv, 'AllowWhiteSpaces', [ref]$at)) { continue }
      if ($at -lt $since) { continue }
      $count++; $lastLine = $line; $lastAt = $at
      if ($line -match $MariaDbCriticalPattern) { $critCount++; $critLine = $line }
    }
    if ($lastLine -and $lastLine.Length -gt 200) { $lastLine = $lastLine.Substring(0, 200) }
    if ($critLine -and $critLine.Length -gt 200) { $critLine = $critLine.Substring(0, 200) }
    $result.mariadb = [ordered]@{ file = $err.FullName; errors = $count; lastAt = ConvertTo-IsoDate $lastAt; last = $lastLine; critical = $critCount; criticalLast = $critLine }
  }
  return $result
}

function Resolve-SpoolDir {
  if (-not $script:SpoolDir) {
    $script:SpoolDir = (Read-IniKeys $EzgedConf @{ 'dirs.spooldir' = 'spool' }).spool
    if (-not $script:SpoolDir -or -not (Test-Path $script:SpoolDir)) { $script:SpoolDir = Join-Path $Root 'var\spool\ezged\instance' }
  }
  return $script:SpoolDir
}

function Get-QueueStates {
  $result = [ordered]@{}
  [void](Resolve-SpoolDir)
  foreach ($q in $Queues) {
    $dir = Join-Path $SpoolDir $q
    if (-not (Test-Path $dir)) { continue }
    $files = @(Get-ChildItem -Path $dir -File -Recurse -ErrorAction SilentlyContinue)
    $oldest = $null
    if ($files.Count -gt 0) {
      $min = ($files | Measure-Object -Property LastWriteTime -Minimum).Minimum
      $oldest = [math]::Round(((Get-Date) - $min).TotalMinutes, 1)
    }
    $result[$q] = [ordered]@{ count = $files.Count; oldestMin = $oldest }
  }
  return $result
}

function Get-DbState {
  if (-not $cfg.dbUser) { return $null }
  $mysql = Join-Path $Root 'mysql\bin\mysql.exe'
  $hostName = if ($cfg.dbHost) { $cfg.dbHost } else { '127.0.0.1' }
  $port = if ($cfg.dbPort) { [string]$cfg.dbPort } else { '3306' }
  $query = "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Max_used_connections','Slow_queries','Uptime')"
  # Mot de passe passe par variable d'environnement : invisible dans la liste des processus.
  $env:MYSQL_PWD = Unprotect-Secret $cfg.dbPasswordProtected
  try {
    $out = & $mysql -h $hostName -P $port -u $cfg.dbUser -N -B -e $query 2>&1
    $code = $LASTEXITCODE
  } finally {
    Remove-Item Env:\MYSQL_PWD -ErrorAction SilentlyContinue
  }
  if ($code -ne 0) {
    return [ordered]@{ ok = $false; error = (($out | Select-Object -First 1) -as [string]) }
  }
  $vals = @{}
  foreach ($line in $out) {
    $parts = ([string]$line) -split "`t"
    if ($parts.Count -ge 2) { $vals[$parts[0]] = [double]$parts[1] }
  }
  return [ordered]@{
    ok                 = $true
    threadsConnected   = $vals['Threads_connected']
    maxUsedConnections = $vals['Max_used_connections']
    slowQueries        = $vals['Slow_queries']
    uptimeHours        = if ($vals['Uptime']) { [math]::Round($vals['Uptime'] / 3600, 1) } else { $null }
  }
}

function Test-PendingReboot {
  if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { return $true }
  if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { return $true }
  $pfr = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue
  return [bool]$pfr
}

# ---------------------------------------------------------------- inventaire (toutes les heures)
# Avertissements sur stderr (PHP : extension php_gettext.dll illisible...) : avec ErrorActionPreference = Stop,
# PowerShell 5 en fait une erreur bloquante et la version n'est pas lue. Ils sont gardes comme simple texte.
function Get-ExeVersion([string]$Exe, [string[]]$ExeArgs, [string]$Pattern) {
  if (-not (Test-Path $Exe)) { return $null }
  $ErrorActionPreference = 'Continue'
  $out = (& $Exe @ExeArgs 2>&1 | ForEach-Object { [string]$_ } | Out-String)
  if ($out -match $Pattern) { return $Matches[1] }
  return $null
}

# Taille du stockage des documents ([dirs] stockagesdir, ex. C:\nchp\var\nchp\instance).
# Parcours couteux (millions de fichiers possibles) : au plus une fois par 24 h, limite a 90 s,
# resultat garde dans state.json entre deux calculs.
function Get-DocStorage {
  # docsDir impose par la configuration : stockage declare dans l'administration EzGED (hors instance.conf).
  $dir = $cfg.docsDir
  if (-not $dir) { $dir = (Read-IniKeys $EzgedConf @{ 'dirs.stockagesdir' = 'dir' }).dir }
  if (-not $dir) { $dir = Join-Path $Root 'var\nchp\instance' }
  $prev = $state.docs
  if (-not $ForceInventory -and $prev -and $prev.dir -eq $dir -and $prev.at -and
    ((Get-Date) - [datetime]$prev.at).TotalHours -lt 24) { return $prev }
  if (-not (Test-Path $dir -PathType Container)) { return [ordered]@{ dir = $dir; found = $false } }

  $sw = [Diagnostics.Stopwatch]::StartNew()
  $bytes = [long]0; $count = [long]0; $partial = $false
  foreach ($f in ([IO.DirectoryInfo]$dir).EnumerateFiles('*', [IO.SearchOption]::AllDirectories)) {
    $bytes += $f.Length; $count++
    if (($count % 2000) -eq 0 -and $sw.Elapsed.TotalSeconds -gt 90) { $partial = $true; break }
  }
  $result = [ordered]@{
    dir     = $dir
    found   = $true
    sizeGB  = [math]::Round($bytes / 1GB, 2)
    files   = $count
    partial = $partial
    seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    at      = (Get-Date).ToString('o')
  }
  $state.docs = $result
  return $result
}

# Lit uniquement les cles demandees d'un fichier INI (jamais les mots de passe).
function Read-IniKeys([string]$Path, [hashtable]$Wanted) {
  $result = @{}
  if (-not (Test-Path $Path)) { return $result }
  $section = ''
  foreach ($line in Get-Content $Path) {
    if ($line -match '^\s*\[(.+)\]\s*$') { $section = $Matches[1]; continue }
    if ($line -match '^\s*([^=#;]+?)\s*=\s*(.*)$') {
      $key = "$section.$($Matches[1])"
      if ($Wanted.ContainsKey($key)) { $result[$Wanted[$key]] = $Matches[2].Trim() }
    }
  }
  return $result
}

# Variables "Define NOM valeur" de la configuration Apache ; SRVROOT reste le dossier Apache reel.
$script:ApacheDefines = @{}
function Resolve-ApachePath([string]$p) {
  $p = $p.Trim().Trim('"')
  foreach ($k in $script:ApacheDefines.Keys) { $p = $p.Replace('${' + $k + '}', $script:ApacheDefines[$k]) }
  $p = $p.Replace('${SRVROOT}', $ApacheRoot)
  $p = $p.Replace('/', '\')
  if ([IO.Path]::IsPathRooted($p)) { $p } else { Join-Path $ApacheRoot $p }
}

# httpd.conf + fichiers inclus, a tous les niveaux (un fichier inclus peut en inclure d'autres :
# httpd.conf > extra\httpd-ezged.conf > extra\httpd-ssl.conf). Dossiers et jokers acceptes.
function Get-ApacheConfFiles {
  $httpd = Join-Path $ApacheRoot 'conf\httpd.conf'
  if (-not (Test-Path $httpd)) { return @() }
  $files = New-Object System.Collections.ArrayList
  $seen = @{}
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($httpd)
  while ($queue.Count -and $files.Count -lt 100) {
    $f = $queue.Dequeue()
    if ($seen[$f.ToLower()]) { continue }
    $seen[$f.ToLower()] = $true
    [void]$files.Add($f)
    foreach ($line in Get-Content $f) {
      if ($line -match '^\s*Define\s+(\w+)\s+(.+)$') {
        if ($Matches[1] -ne 'SRVROOT') { $script:ApacheDefines[$Matches[1]] = $Matches[2].Trim().Trim('"') }
      } elseif ($line -match '^\s*Include(?:Optional)?\s+(.+)$') {
        foreach ($inc in @(Get-ChildItem -Path (Resolve-ApachePath $Matches[1]) -File -ErrorAction SilentlyContinue)) { $queue.Enqueue($inc.FullName) }
      }
    }
  }
  return @($files)
}

# Ports Apache (directives Listen) et protocole : https si "Listen 443 https" ou si un
# <VirtualHost *:port> active SSLEngine. Ports habituels sur EzGED : 80 ou 8000, 443 ou 4430.
function Get-ApacheListen {
  $ports = [ordered]@{}
  $ssl = @{}
  foreach ($f in @(Get-ApacheConfFiles)) {
    $vhostPorts = @()
    foreach ($line in Get-Content $f) {
      if ($line -match '^\s*Listen\s+(?:\S+:)?(\d+)(?:\s+(\w+))?') {
        $ports[$Matches[1]] = $true
        if ($Matches[2] -eq 'https') { $ssl[$Matches[1]] = $true }
      } elseif ($line -match '^\s*<VirtualHost\s+([^>]+)>') {
        $vhostPorts = @([regex]::Matches($Matches[1], ':(\d+)') | ForEach-Object { $_.Groups[1].Value })
      } elseif ($line -match '^\s*</VirtualHost>') {
        $vhostPorts = @()
      } elseif ($line -match '^\s*SSLEngine\s+on') {
        foreach ($vp in $vhostPorts) { $ssl[$vp] = $true }
      }
    }
  }
  return @($ports.Keys | ForEach-Object { [ordered]@{ port = [int]$_; https = [bool]$ssl[$_] } })
}

function Get-ApacheCertificates {
  $files = @(Get-ApacheConfFiles)
  if (-not $files.Count) { return @() }
  $resolve = { param($p) Resolve-ApachePath $p }
  $certs = @()
  $seen = @{}
  foreach ($f in $files) {
    foreach ($line in Get-Content $f) {
      if ($line -match '^\s*SSLCertificateFile\s+(.+)$') {
        $path = & $resolve $Matches[1]
        if ($seen.ContainsKey($path) -or -not (Test-Path $path)) { continue }
        $seen[$path] = $true
        $cert = Invoke-Safe "cert $path" { New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList $path }
        if ($cert) {
          $certs += [ordered]@{
            file     = $path
            subject  = $cert.Subject
            notAfter = ConvertTo-IsoDate $cert.NotAfter
            daysLeft = [int][math]::Floor(($cert.NotAfter - (Get-Date)).TotalDays)
            thumbprint = $cert.Thumbprint
          }
        }
      }
    }
  }
  return $certs
}

# Sites Apache : un par <VirtualHost> (et un pour la configuration hors bloc s'il y a un ServerName),
# avec port, SSL, ServerName, ServerAlias et adresses de redirection (Redirect, RedirectMatch,
# RewriteRule vers une URL http(s)). Sert a afficher l'adresse publique de chaque serveur.
function Get-ApacheSites {
  $sites = @()
  $mainName = $null
  foreach ($f in @(Get-ApacheConfFiles)) {
    $cur = $null
    foreach ($line in Get-Content $f) {
      if ($line -match '^\s*<VirtualHost\s+([^>]+)>') {
        $port = [regex]::Match($Matches[1], ':(\d+)')
        $cur = [ordered]@{ port = if ($port.Success) { [int]$port.Groups[1].Value } else { $null }; ssl = $false; serverName = $null; aliases = @(); redirects = @() }
      } elseif ($line -match '^\s*</VirtualHost>') {
        if ($cur) { $sites += $cur }
        $cur = $null
      } elseif ($line -match '^\s*ServerName\s+(\S+)') {
        $name = $Matches[1].Trim('"')
        if ($cur) { $cur.serverName = $name } elseif (-not $mainName) { $mainName = $name }
      } elseif ($cur -and $line -match '^\s*ServerAlias\s+(.+)$') {
        $cur.aliases += @($Matches[1].Trim() -split '\s+' | Where-Object { $_ })
      } elseif ($cur -and $line -match '^\s*SSLEngine\s+on') {
        $cur.ssl = $true
      } elseif ($cur -and $line -match '^\s*(Redirect\w*|RewriteRule)\s.*?(https?://[^\s"]+)') {
        if ($cur.redirects -notcontains $Matches[2]) { $cur.redirects += $Matches[2] }
      }
    }
  }
  if ($mainName) { $sites += [ordered]@{ port = $null; ssl = $false; serverName = $mainName; aliases = @(); redirects = @(); main = $true } }
  return $sites
}

function Get-WindowsUpdateState {
  $pending = Invoke-Safe 'windows-update' {
    $searcher = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
    $searcher.Search("IsInstalled=0 and IsHidden=0 and Type='Software'").Updates.Count
  }
  $lastHotfix = Invoke-Safe 'hotfix' {
    Get-HotFix | Where-Object InstalledOn | Sort-Object InstalledOn -Descending | Select-Object -First 1
  }
  return [ordered]@{
    pending         = $pending
    lastInstalledAt = if ($lastHotfix) { ConvertTo-IsoDate $lastHotfix.InstalledOn } else { $null }
  }
}

# Version EzGED (3.5, 4.2...) : revision.txt ne donne que la revision. Lue dans le pied de page de l'interface,
# sinon dans le chemin de compilation garde par les fichiers Python (usr\local\4.2\ezged\...) : la plus haute version de bin et lib
# est la version installee (des fichiers inchanges d'une version precedente peuvent rester).
function Get-EzgedVersion {
  $base = Join-Path $Root 'usr\local\nchp\ezged'
  $latin1 = [Text.Encoding]::GetEncoding(28591)
  # 1. Pied de page de l'interface ("EzGED 3.5.26693 : Licence accordee a ...") : version ecrite en dur
  #    dans www\apps\user\user.js, en 3.x comme en 4.x.
  $js = Join-Path $base 'www\apps\user\user.js'
  if ((Test-Path $js) -and (Get-Item $js).Length -lt 20MB) {
    $text = $latin1.GetString([IO.File]::ReadAllBytes($js))
    $m = [regex]::Match($text, 'EzGED (\d+\.\d+)\.[^<]{0,160}?Licence')
    if (-not $m.Success) { $m = [regex]::Match($text, 'EzGED (\d+\.\d+)\.\s*[''"]\s*\+') }
    if ($m.Success) { return $m.Groups[1].Value }
  }
  # 2. A defaut, chemin de compilation des fichiers Python (4.x).
  $files = @('bin', 'lib') | ForEach-Object { Get-ChildItem (Join-Path $base $_) -Filter '*.pyc' -File -ErrorAction SilentlyContinue }
  $best = $null
  foreach ($f in ($files | Select-Object -First 400)) {
    if ($f.Length -gt 5MB) { continue }
    $text = $latin1.GetString([IO.File]::ReadAllBytes($f.FullName))
    foreach ($m in [regex]::Matches($text, 'usr[\\/]local[\\/](\d+\.\d+)[\\/]ezged')) {
      $v = [version]$m.Groups[1].Value
      if (-not $best -or $v -gt $best) { $best = $v }
    }
  }
  if ($best) { return $best.ToString() }
  return $null
}

function Get-Inventory {
  $os = Get-CimInstance Win32_OperatingSystem
  $nt = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $build = "$($nt.CurrentBuildNumber)"
  if ($nt.UBR) { $build = "$build.$($nt.UBR)" }
  $cs = Get-CimInstance Win32_ComputerSystem
  $cpus = @(Get-CimInstance Win32_Processor)
  $bios = Invoke-Safe 'bios' { Get-CimInstance Win32_BIOS }

  $ezConf = Read-IniKeys $EzgedConf @{ 'ezged.port' = 'port'; 'ezged.repository' = 'repository'; 'db.db_database' = 'database' }
  $revisionFile = Join-Path $Root 'etc\nchp\ezged\revision.txt'

  $dbSizeMB = $null
  if ($ezConf.database) {
    $dataDir = Join-Path $Root "mysql\data\$($ezConf.database)"
    if (Test-Path $dataDir) {
      $dbSizeMB = [math]::Round(((Get-ChildItem $dataDir -File -Recurse | Measure-Object Length -Sum).Sum) / 1MB)
    }
  }

  $docs = Invoke-Safe 'docs' { Get-DocStorage }

  return [ordered]@{
    os             = [ordered]@{
      caption     = $os.Caption
      version     = if ($nt.DisplayVersion) { $nt.DisplayVersion } else { $os.Version }
      build       = $build
      installDate = ConvertTo-IsoDate $os.InstallDate
    }
    versions       = [ordered]@{
      # Revision (revision.txt : "13 (32385)" ou "32444") et version (4.2) d'EzGED.
      # else $null explicite : sinon PowerShell 3/4 serialise le "rien" renvoye en objet vide {}.
      ezged   = Invoke-Safe 'ezged-revision' { if (Test-Path $revisionFile) { ([string](Get-Content $revisionFile -Raw)).Trim() } else { $null } }
      ezgedVersion = Invoke-Safe 'ezged-version' { Get-EzgedVersion }
      apache  = Invoke-Safe 'apache-version' { Get-ExeVersion (Join-Path $ApacheRoot 'bin\httpd.exe') @('-v') 'Apache/(\S+)' }
      php     = Invoke-Safe 'php-version' { Get-ExeVersion (Join-Path $ApacheRoot 'php\php.exe') @('-v') 'PHP (\d\S*)' }
      mariadb = Invoke-Safe 'mariadb-version' { Get-ExeVersion (Join-Path $Root 'mysql\bin\mysqld.exe') @('--version') 'Ver (\S+)' }
    }
    ezged          = [ordered]@{
      root       = $Root
      port       = $ezConf.port
      repository = $ezConf.repository
      database   = $ezConf.database
      dbSizeMB   = $dbSizeMB
      docs       = $docs
    }
    windowsUpdates = Get-WindowsUpdateState
    certificates   = @(Invoke-Safe 'certificates' { Get-ApacheCertificates } @())
    apacheSites    = @(Invoke-Safe 'apache-sites' { Get-ApacheSites } @())
    # Agent 0.4.11 : fichiers que le nettoyage supprimerait (apercu affiche dans la console).
    cleanup        = Invoke-Safe 'cleanup' { Get-CleanupPlan }
    # Fichiers de configuration Apache lus (diagnostic : SSL ou sites introuvables).
    apacheConf     = @(Invoke-Safe 'apache-conf' { Get-ApacheConfFiles } @())
    hardware       = [ordered]@{
      model   = $cs.Model
      cpuName = ($cpus | Select-Object -First 1).Name
      cores   = ($cpus | Measure-Object NumberOfCores -Sum).Sum
      # Agent 0.4.8 : fabricant, numero de serie (Service Tag Dell), BIOS (date = indice d'age), memoire, processeurs.
      manufacturer = [string]$cs.Manufacturer
      sockets = $cpus.Count
      memGB   = [math]::Round([double]$cs.TotalPhysicalMemory / 1GB)
      serial  = Invoke-Safe 'bios-serial' { ([string]$bios.SerialNumber).Trim() }
      biosVersion = Invoke-Safe 'bios-version' { ([string]$bios.SMBIOSBIOSVersion).Trim() }
      biosDate = Invoke-Safe 'bios-date' { if ($bios.ReleaseDate) { ConvertTo-IsoDate $bios.ReleaseDate } else { $null } }
    }
  }
}

# ---------------------------------------------------------------- nettoyage des vieux fichiers
# Fichiers de plus de $CleanupDays jours, par categorie, dans des dossiers fixes. Jamais les documents
# EzGED ni la base. Les $CleanupKeepDumps dumps les plus recents sont toujours gardes, meme anciens.
$CleanupDays = 60
$CleanupKeepDumps = 7
$CleanupKeys = @('dumps', 'apacheLogs', 'ezgedLogs', 'temp', 'queues')
# Files surveillees (alertes "Files" de la console) : enqueued, wait, ocr, convd, pdf2txt, ps2pdf par defaut.
$CleanupQueues = @($Queues)
# Journaux et leurs rotations (.log, .log.1, .log.2026-01-01, .log.zip) : jamais un .exe ou un .py voisin.
$LogNameRe = '\.log(\.(\d[\d-]*|zip|gz|7z|bak|old))*$'

function Get-OldFiles([string]$Dir, [switch]$Recurse, [string]$NameRe) {
  if (-not $Dir -or -not (Test-Path $Dir -PathType Container)) { return @() }
  $cutoff = (Get-Date).AddDays(-$CleanupDays)
  return @(Get-ChildItem -Path $Dir -File -Recurse:$Recurse -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.LastWriteTime -lt $cutoff -and (-not $NameRe -or $_.Name -match $NameRe) })
}

# Dossiers d'une categorie, et elements a supprimer (fichiers, ou dossiers dump_* entiers).
function Get-CleanupSet([string]$Key) {
  $dirs = @(); $items = @()
  switch ($Key) {
    'dumps' {
      $dirs = @($BackupDirs | Where-Object { Test-Path $_ -PathType Container })
      $cutoff = (Get-Date).AddDays(-$CleanupDays)
      $items = @($dirs | ForEach-Object {
          Get-ChildItem -Path $_ -ErrorAction SilentlyContinue | Where-Object {
            ($_.PSIsContainer -and $_.Name -match '^dump') -or
            (-not $_.PSIsContainer -and ($_.Name -match '^dump.*\.(zip|7z|gz|sql)$' -or $_.Name -match '\.sql(\.(gz|zip|7z))?$'))
          }
        } | Sort-Object LastWriteTime -Descending | Select-Object -Skip $CleanupKeepDumps | Where-Object { $_.LastWriteTime -lt $cutoff })
    }
    'apacheLogs' {
      $dirs = @(Join-Path $ApacheRoot 'logs')
      $items = Get-OldFiles $dirs[0] -NameRe $LogNameRe
    }
    'ezgedLogs' {
      $ini = Read-IniKeys $EzgedConf @{ 'dirs.logdir' = 'logdir'; 'jobd.logfile' = 'jobd' }
      $logDir = if ($ini.logdir) { $ini.logdir } else { Join-Path $Root 'var\log' }
      $dirs = @($logDir)
      if ($ini.jobd) { $dirs += Split-Path -Parent $ini.jobd }
      $dirs = @($dirs | Where-Object { $_ } | Select-Object -Unique)
      $items = @(Get-OldFiles $logDir -Recurse -NameRe $LogNameRe) +
        @($dirs | Where-Object { $_ -ne $logDir } | ForEach-Object { Get-OldFiles $_ -NameRe $LogNameRe })
    }
    'temp' {
      $dirs = @((Join-Path $env:SystemRoot 'Temp'), (Join-Path $env:SystemRoot 'SoftwareDistribution\Download'))
      $items = @($dirs | ForEach-Object { Get-OldFiles $_ -Recurse })
    }
    'queues' {
      $spool = Resolve-SpoolDir
      $dirs = @($CleanupQueues | ForEach-Object { Join-Path $spool $_ })
      $items = @($dirs | ForEach-Object { Get-OldFiles $_ -Recurse })
    }
    default { throw "categorie inconnue : $Key" }
  }
  return [pscustomobject]@{ dirs = @($dirs); items = @($items | Where-Object { $_ }) }
}

function Get-CleanupPlan {
  return [ordered]@{
    days      = $CleanupDays
    keepDumps = $CleanupKeepDumps
    sets      = @($CleanupKeys | ForEach-Object {
        $key = $_
        $set = Get-CleanupSet $key
        [ordered]@{
          key   = $key
          dirs  = @($set.dirs | Where-Object { Test-Path $_ -PathType Container })
          count = $set.items.Count
          bytes = [long](($set.items | ForEach-Object { Get-DumpSize $_ } | Measure-Object -Sum).Sum)
        }
      })
  }
}

function Format-Size([double]$Bytes) {
  if ($Bytes -ge 1GB) { return '{0:N1} Go' -f ($Bytes / 1GB) }
  if ($Bytes -ge 1MB) { return '{0:N0} Mo' -f ($Bytes / 1MB) }
  if ($Bytes -ge 1KB) { return '{0:N0} Ko' -f ($Bytes / 1KB) }
  return "$([long]$Bytes) octets"
}

function Invoke-Cleanup([string]$Target) {
  $keys = @(([string]$Target) -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if (-not $keys.Count) { throw 'aucune categorie' }
  foreach ($k in $keys) { if (-not ($CleanupKeys -contains $k)) { throw "categorie inconnue : $k" } }
  $parts = @()
  foreach ($k in $keys) {
    $set = Get-CleanupSet $k
    $n = 0; $failed = 0; [long]$freed = 0
    foreach ($item in $set.items) {
      $size = Get-DumpSize $item
      try { Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction Stop; $n++; $freed += $size } catch { $failed++ }
    }
    $part = "$k : $n supprime(s), $(Format-Size $freed)"
    if ($failed) { $part += ", $failed en echec (fichier utilise ou protege)" }
    $parts += $part
  }
  # Inventaire au prochain passage : l'apercu de la console est aussitot a jour.
  $state.lastInventory = $null
  return "Plus de $CleanupDays jours. " + ($parts -join ' ; ')
}

# ---------------------------------------------------------------- envoi
# Frequences : chaque minute pour ce qui peut tomber (services, ports, ressources, files),
# 5 a 15 min pour le reste (resultat en cache), inventaire toutes les heures.
$report = [ordered]@{
  agentVersion  = $AgentVersion
  hostname      = $env:COMPUTERNAME
  machineId     = Invoke-Safe 'machineId' { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid).MachineGuid }
  collectedAt   = ConvertTo-IsoDate (Get-Date)
  metrics       = Invoke-Safe 'metrics' { Get-Metrics }
  services      = @(Invoke-Safe 'services' { Get-ServiceStates } @())
  processes     = @(Invoke-Safe 'processes' { Get-ProcessStates } @())
  http          = Invoke-Safe 'http' {
    $port = (Read-IniKeys $EzgedConf @{ 'ezged.port' = 'port' }).port
    if (-not $port) { $port = '8080' }
    Test-Http "http://127.0.0.1:$port/"
  }
  # Acces web via Apache, teste en local sur chaque port Listen (liste relue toutes les 15 min).
  # Toute reponse < 500 prouve qu'Apache sert le port (la racine peut renvoyer 404 selon la configuration).
  apache        = @(Invoke-Safe 'apache' {
    @(Get-Cached 'apacheListen' 15 { Get-ApacheListen }) | Where-Object { $_ } | ForEach-Object {
      $scheme = if ($_.https) { 'https' } else { 'http' }
      Test-Http "${scheme}://127.0.0.1:$($_.port)/" -Local
    }
  } @())
  web           = if ($WebUrl) { Invoke-Safe 'web' { Test-Http $WebUrl -Strict } } else { $null }
  backup        = Get-Cached 'backup' 10 { Get-BackupState }
  veeam         = Get-Cached 'veeam' 5 { Get-VeeamState }
  teamviewerId  = Get-Cached 'teamviewer' 60 { Get-TeamViewerId }
  queues        = Invoke-Safe 'queues' { Get-QueueStates }
  db            = Invoke-Safe 'db' { Get-DbState }
  pendingReboot = Get-Cached 'reboot' 10 { Test-PendingReboot }
  events        = Get-Cached 'events' 15 { Get-EventHealth }
  # Journaux relus a chaque rapport tant qu'un service surveille ne tourne pas, sinon toutes les 10 min.
  serviceEvents = $null
  disksHealth   = @(@(Get-Cached 'diskHealth' 60 { Get-DiskHealth }) | Where-Object { $_ })
  raid          = Get-Cached 'raid' 30 { Get-RaidState }
  # Redemarrage mensuel : relu a chaque rapport (fenetre de maintenance cote console).
  rebootSchedule = Invoke-Safe 'rebootSchedule' { Get-RebootSchedule }
  logs          = Get-Cached 'logs' 15 { Get-LogErrors }
}
$svcDown = @($report.services | Where-Object { $_ -and $_.status -ne 'Running' }).Count -gt 0
$report.serviceEvents = @(if ($svcDown) { Invoke-Safe 'serviceEvents' { Get-ServiceEvents } @() } else { @(Get-Cached 'serviceEvents' 10 { Get-ServiceEvents }) | Where-Object { $_ } })
if ($report.backup) { $report.backup.ageHours = Get-AgeHours $report.backup.lastAt }
if ($report.veeam) { $report.veeam.okAgeHours = Get-AgeHours $report.veeam.lastOkAt }
if ($null -eq $report.pendingReboot) { $report.pendingReboot = $false }

# Services arretes : depuis quand (redemarrage automatique seulement apres deux rapports consecutifs).
foreach ($sv in @($report.services | Where-Object { $_ })) {
  if ($sv.status -eq 'Stopped') { if (-not $state.downSince[$sv.name]) { $state.downSince[$sv.name] = (Get-Date).ToString('o') } }
  else { $state.downSince.Remove($sv.name) }
}
# Redemarrages automatiques faits apres le rapport precedent : remontes avec celui-ci.
if (@($state.autoPending).Count) { $report.autoActions = @($state.autoPending) }

# Nouvelle version de l'agent : inventaire tout de suite, pour les informations qu'elle ajoute.
$inventoryDue = $ForceInventory -or -not $state.lastInventory -or ($state.inventoryAgent -ne $AgentVersion) -or
  (((Get-Date) - [datetime]$state.lastInventory).TotalMinutes -ge $state.inventoryIntervalMin)
if ($inventoryDue) {
  $report.inventory = Invoke-Safe 'inventory' { Get-Inventory }
}

# Sante de l'agent : duree de collecte, collectes en echec, environnement d'execution.
$report.agent = [ordered]@{
  durationMs = [int]$script:Clock.ElapsedMilliseconds
  # Rapport avec inventaire : bien plus long (recherche Windows Update), juge avec un autre seuil.
  inventory  = [bool]$report.inventory
  errors     = @($script:CollectErrors)
  ps         = $PSVersionTable.PSVersion.ToString()
  dotnet     = Invoke-Safe 'dotnet' { [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release).Release }
  autoUpdate = ($cfg.autoUpdate -ne $false)
}

$json = $report | ConvertTo-Json -Depth 8 -Compress

if ($DryRun) {
  $report | ConvertTo-Json -Depth 8
  return
}

# ---------------------------------------------------------------- remplacement du certificat SSL
# Demande depuis la console (page Certificat SSL) : l'agent recoit le certificat, la chaine et la cle,
# remplace les fichiers declares dans la configuration Apache, teste la configuration, redemarre
# Apache et verifie le certificat presente en HTTPS local. Au moindre echec : anciens fichiers remis.

# Trios (certificat, cle, chaine) de la configuration Apache : un par bloc (<VirtualHost> ou hors bloc).
function Get-ApacheSslSets {
  $sets = @()
  $seen = @{}
  foreach ($f in @(Get-ApacheConfFiles)) {
    $blk = @{}
    foreach ($line in (@(Get-Content $f) + @('</VirtualHost>'))) {
      if ($line -match '^\s*</?VirtualHost') {
        if ($blk.cert) {
          $k = "$($blk.cert)|$($blk.key)|$($blk.chain)"
          if (-not $seen[$k]) { $seen[$k] = $true; $sets += [pscustomobject]@{ cert = $blk.cert; key = $blk.key; chain = $blk.chain } }
        }
        $blk = @{}
      } elseif ($line -match '^\s*SSLCertificateFile\s+(.+)$') { $blk.cert = Resolve-ApachePath $Matches[1] }
      elseif ($line -match '^\s*SSLCertificateKeyFile\s+(.+)$') { $blk.key = Resolve-ApachePath $Matches[1] }
      elseif ($line -match '^\s*SSLCertificateChainFile\s+(.+)$') { $blk.chain = Resolve-ApachePath $Matches[1] }
    }
  }
  return $sets
}

function Get-CertCn($Cert) {
  return $Cert.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false).ToLower()
}

# Executable lance sans PowerShell : httpd ecrit sur stderr, ce qui leverait une erreur ici.
# Seul stderr est lu : httpd -t y ecrit tout son resultat.
function Invoke-Exe([string]$Exe, [string]$Arguments) {
  $psi = New-Object Diagnostics.ProcessStartInfo $Exe, $Arguments
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $false
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $p = [Diagnostics.Process]::Start($psi)
  $err = $p.StandardError.ReadToEnd()
  if (-not $p.WaitForExit(60000)) { try { $p.Kill() } catch { }; throw "$Exe : delai depasse" }
  return [pscustomobject]@{ code = $p.ExitCode; output = $err.Trim() }
}

function Restart-Apache {
  $logical = @($Services | Where-Object { $_ -like 'Apache*' })[0]
  $name = if ($logical) { $script:ServiceReal[$logical] } else { 'Apache2.4' }
  Restart-Service -Name $name -Force
  $svc = Get-Service -Name $name
  $svc.WaitForStatus('Running', [TimeSpan]::FromSeconds(60))
  Start-Sleep -Seconds 3
  $svc.Refresh()
  if ($svc.Status -ne 'Running') { throw "service $name arrete juste apres son redemarrage" }
}

# Certificat presente par Apache en boucle locale (SNI = nom du certificat).
function Get-LocalTlsCert([int]$Port, [string]$HostName) {
  $tcp = New-Object Net.Sockets.TcpClient
  try {
    $iar = $tcp.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(5000)) { throw "port $Port injoignable" }
    $tcp.EndConnect($iar)
    $cb = [Net.Security.RemoteCertificateValidationCallback]{ $true }
    $ssl = New-Object Net.Security.SslStream($tcp.GetStream(), $false, $cb)
    $ssl.ReadTimeout = 10000
    $protocols = [Security.Authentication.SslProtocols]::Tls12 -bor [Security.Authentication.SslProtocols]::Tls11 -bor [Security.Authentication.SslProtocols]::Tls
    $ssl.AuthenticateAsClient($HostName, $null, $protocols, $false)
    $remote = $ssl.RemoteCertificate
    if (-not $remote) { throw "port $Port : aucun certificat recu" }
    # Copie des octets, lus avant la fermeture : le certificat de la connexion est alors libere.
    return New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList (, $remote.GetRawCertData())
  } finally { $tcp.Close() }
}

# Chaque port HTTPS qui presente un certificat de ce nom doit presenter le nouveau.
function Test-ApacheCert([string]$Thumb, [string]$Cn) {
  $ports = @(Get-ApacheListen | Where-Object { $_.https } | ForEach-Object { $_.port })
  if (-not $ports.Count) { $ports = @(443) }
  $sni = if ($Cn.StartsWith('*.')) { 'ezged.' + $Cn.Substring(2) } else { $Cn }
  $matched = 0
  foreach ($port in $ports) {
    $seen = $null; $last = $null
    for ($i = 0; $i -lt 5 -and -not $seen; $i++) {
      try { $seen = Get-LocalTlsCert $port $sni } catch { $last = $_.Exception.Message; Start-Sleep -Seconds 2 }
    }
    if (-not $seen) { return "HTTPS local injoignable sur le port $port ($last)" }
    if ((Get-CertCn $seen) -ne $Cn) { continue }
    if ($seen.Thumbprint -ne $Thumb) { return "le port $port presente encore l'ancien certificat" }
    $matched++
  }
  if (-not $matched) { return "aucun port HTTPS ($($ports -join ', ')) ne presente le certificat $Cn" }
  return $null
}

function Install-SslBundle($P, [string]$Expected) {
  $X509 = 'Security.Cryptography.X509Certificates.X509Certificate2'
  $newCert = New-Object $X509 -ArgumentList (, [Text.Encoding]::ASCII.GetBytes([string]$P.cert))
  if ($newCert.Thumbprint -ne $Expected.ToUpper() -or $newCert.Thumbprint -ne ([string]$P.thumbprint).ToUpper()) {
    throw 'certificat recu different de celui annonce par la console'
  }
  if (-not ([string]$P.key).Contains('PRIVATE KEY') -or -not ([string]$P.chain).Contains('CERTIFICATE')) { throw 'fichiers recus incomplets' }
  $cn = ([string]$P.cn).ToLower()

  $sets = @(Get-ApacheSslSets | Where-Object { (Test-Path $_.cert) -and ((Get-CertCn (New-Object $X509 -ArgumentList $_.cert)) -eq $cn) })
  if (-not $sets.Count) { throw "aucun certificat $cn dans la configuration Apache" }
  foreach ($s in $sets) { if (-not $s.key) { throw "pas de SSLCertificateKeyFile associe a $($s.cert)" } }

  # Contenu de chaque fichier ; sans SSLCertificateChainFile, la chaine suit le certificat dans le meme fichier.
  $writes = [ordered]@{}
  foreach ($s in $sets) {
    if ($s.chain) { $writes[$s.cert] = [string]$P.cert; $writes[$s.chain] = [string]$P.chain }
    else { $writes[$s.cert] = [string]$P.cert + [string]$P.chain }
    $writes[$s.key] = [string]$P.key
  }

  # Sauvegarde a cote des originaux (memes droits d'acces que la cle actuelle).
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backups = [ordered]@{}
  foreach ($path in $writes.Keys) {
    if (Test-Path $path) { Copy-Item $path "$path.avant-$stamp" -Force; $backups[$path] = "$path.avant-$stamp" }
    else { $backups[$path] = $null }
  }

  $enc = New-Object Text.UTF8Encoding($false)
  $restarted = $false
  try {
    foreach ($path in $writes.Keys) {
      [IO.File]::WriteAllText($path, ($writes[$path] -replace "`r?`n", "`r`n"), $enc)
    }
    $syntax = Invoke-Exe (Join-Path $ApacheRoot 'bin\httpd.exe') '-t'
    if ($syntax.code -ne 0) { throw "configuration Apache refusee (httpd -t) : $($syntax.output)" }
    $restarted = $true
    Restart-Apache
    $check = Test-ApacheCert $newCert.Thumbprint $cn
    if ($check) { throw $check }
  } catch {
    $err = $_.Exception.Message
    foreach ($path in $backups.Keys) {
      if ($backups[$path]) { Copy-Item $backups[$path] $path -Force } else { Remove-Item $path -Force -ErrorAction SilentlyContinue }
    }
    # Apache pas encore redemarre (echec avant) : il tourne toujours avec les anciens fichiers.
    $back = if (-not $restarted) { 'anciens fichiers remis, Apache pas redemarre' }
    else { try { Restart-Apache; 'anciens fichiers remis, Apache redemarre' } catch { "anciens fichiers remis, mais Apache ne redemarre pas : $($_.Exception.Message)" } }
    throw "$err ; $back"
  }
  return "certificat $cn remplace, expire le $($newCert.NotAfter.ToString('dd/MM/yyyy')) : $(@($writes.Keys) -join ', ') (sauvegardes *.avant-$stamp)"
}

function Invoke-SslDeploy($Offer, [string]$Token) {
  if (-not $Offer -or -not $Offer.id) { return }
  $url = $cfg.serverUrl.TrimEnd('/') + "/api/agent/ssl/$($Offer.id)"
  $headers = @{ Authorization = "Bearer $Token" }
  # Fichiers non remis (deja pris en charge, reseau...) : rien a signaler, la console reproposera.
  $payload = Invoke-RestMethod -Uri $url -Headers $headers -TimeoutSec 30 @Basic
  Write-Log "SSL : remplacement du certificat $($Offer.cn)"
  $ok = $false
  try { $msg = Install-SslBundle $payload ([string]$Offer.thumbprint); $ok = $true } catch { $msg = $_.Exception.Message }
  $payload = $null
  Write-Log ("SSL : " + $(if ($ok) { 'OK ' } else { 'ECHEC ' }) + $msg)
  $body = @{ ok = $ok; message = $msg } | ConvertTo-Json -Compress
  Invoke-RestMethod -Method Post -Uri "$url/result" -Headers $headers -ContentType 'application/json; charset=utf-8' `
    -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30 @Basic | Out-Null
  if ($ok) {
    # Inventaire au prochain passage : la console voit le nouveau certificat sans attendre une heure.
    $state.lastInventory = $null
    $state | ConvertTo-Json -Depth 10 | Set-Content -Path $StateFile -Encoding UTF8
  }
}

# ---------------------------------------------------------------- actions a distance
# Liste fermee, sans script libre : redemarrer un service surveille ($Services), resynchroniser l'heure,
# nettoyer les vieux fichiers, planifier ou supprimer le redemarrage mensuel.
# Demandees depuis la fiche du serveur, executees apres le rapport, resultat renvoye aussitot.

function Restart-Monitored([string]$Logical) {
  if (-not ($Services -contains $Logical)) { throw "service non surveille : $Logical" }
  $real = $script:ServiceReal[$Logical]
  if ($Logical -like 'Apache*') { Restart-Apache; return "$real redemarre" }
  $svc = Get-Service -Name $real
  # Restart-Service -Force arrete aussi les services dependants : ceux qui tournaient sont relances.
  $deps = @($svc.DependentServices | Where-Object { $_.Status -eq 'Running' } | ForEach-Object { $_.Name })
  $wasRunning = ($svc.Status -eq 'Running')
  if ($wasRunning) { Restart-Service -Name $real -Force } else { Start-Service -Name $real }
  $svc.WaitForStatus('Running', [TimeSpan]::FromSeconds(120))
  foreach ($d in $deps) { Start-Service -Name $d -ErrorAction SilentlyContinue }
  $msg = if ($wasRunning) { "$real redemarre" } else { "$real demarre" }
  if ($deps.Count) { $msg += " (services dependants relances : $($deps -join ', '))" }
  return $msg
}

function Invoke-TimeResync {
  $w = Get-Service -Name W32Time
  if ($w.Status -ne 'Running') { Start-Service -Name W32Time; $w.WaitForStatus('Running', [TimeSpan]::FromSeconds(30)) }
  $out = (& w32tm.exe /resync /force | ForEach-Object { [string]$_ } | Where-Object { $_.Trim() }) -join ' '
  $code = $LASTEXITCODE
  $src = ((& w32tm.exe /query /source | Select-Object -First 1) -as [string])
  # w32tm renvoie le code 0 meme quand la resynchronisation echoue (source injoignable, UDP 123 bloque) :
  # seul le message de reussite fait foi ("The command completed successfully" ou "...correctement").
  if ($code -ne 0 -or $out -notmatch 'successfully|correctement') { throw ("$out Source : $src").Trim() }
  return ("$out Source : $src").Trim()
}

# Redemarrage mensuel planifie (actions reboot-schedule / reboot-unschedule). La tache planifiee
# n'execute que le script fixe ci-dessous, ecrit par l'agent : la console n'envoie qu'un creneau
# (semaine, jour, heure) verifie ici, jamais de commande. Tache creee par l'API COM du Planificateur
# (Windows 2008 R2 et plus) : schtasks /TR ne supporte pas bien les chemins entre guillemets depuis PowerShell.
$RebootTaskFolder = '\EzGedCC'
$RebootTaskName = 'Redemarrage mensuel'
$RebootScript = Join-Path $BaseDir 'reboot-monthly.ps1'
$RebootLog = Join-Path $BaseDir 'reboot.log'
$RebootWeeks = @{ FIRST = 1; SECOND = 2; THIRD = 4; FOURTH = 8 }
$RebootDays = [ordered]@{ SUN = 1; MON = 2; TUE = 4; WED = 8; THU = 16; FRI = 32; SAT = 64 }
$RebootDayXml = @{ Sunday = 'SUN'; Monday = 'MON'; Tuesday = 'TUE'; Wednesday = 'WED'; Thursday = 'THU'; Friday = 'FRI'; Saturday = 'SAT' }

# Script lance par la tache : attend la fin d'un dump en cours (60 min au plus), arrete proprement
# EzGED, Apache puis MariaDB (5 min au plus chacun), puis redemarre Windows. Si MariaDB ne s'arrete
# pas, le redemarrage est annule et les services relances : un arret force peut corrompre InnoDB.
function Get-RebootScriptText {
  $order = @('EzGED', 'Apache2.4', 'Apache2.2', 'MySQL') | Where-Object { $Services -contains $_ } | ForEach-Object { $script:ServiceReal[$_] }
  $q = { param($s) "'" + ([string]$s).Replace("'", "''") + "'" }
  $dirs = (@($BackupDirs) | ForEach-Object { & $q $_ }) -join ', '
  $stop = (@($order) | ForEach-Object { & $q $_ }) -join ', '
  return @"
# Genere par l'agent EzGed ControlCenter $AgentVersion (redemarrage mensuel planifie). Ne pas modifier :
# l'agent le reecrit a chaque rapport.
`$ErrorActionPreference = 'Continue'
`$Log = $(& $q $RebootLog)
function Log([string]`$m) { Add-Content -Path `$Log -Value ("{0} {1}" -f (Get-Date -Format 's'), `$m) -Encoding UTF8 }
`$DumpDirs = @($dirs)
`$Stop = @($stop)
Log 'Debut du redemarrage mensuel'
`$busy = @()
for (`$i = 0; `$i -lt 60; `$i++) {
  `$limit = (Get-Date).AddMinutes(-10)
  `$busy = @(`$DumpDirs | Where-Object { Test-Path `$_ -PathType Container } | ForEach-Object {
      Get-ChildItem -Path `$_ -Recurse -ErrorAction SilentlyContinue | Where-Object { `$_.LastWriteTime -gt `$limit }
    })
  if (-not `$busy.Count) { break }
  if (`$i -eq 0) { Log ("Dump en cours d'ecriture (" + `$busy[0].Name + ') : attente') }
  Start-Sleep -Seconds 60
}
if (`$busy.Count) { Log 'ECHEC : dump toujours en cours apres 60 min, redemarrage annule'; exit 2 }
`$stopped = @()
foreach (`$n in `$Stop) {
  `$s = Get-Service -Name `$n -ErrorAction SilentlyContinue
  if (-not `$s -or `$s.Status -eq 'Stopped') { continue }
  try {
    # ServiceController.Stop arrete aussi les services dependants ; attente bornee (Stop-Service peut bloquer).
    `$s.Stop()
    `$s.WaitForStatus('Stopped', [TimeSpan]::FromMinutes(5))
    `$stopped += `$n
    Log "`$n arrete"
  } catch {
    Log ("ECHEC : arret de `$n impossible (" + `$_.Exception.Message + '), redemarrage annule, services relances')
    foreach (`$r in @(`$stopped)[(`$stopped.Count - 1)..0]) { if (`$r) { Start-Service -Name `$r -ErrorAction SilentlyContinue } }
    Start-Service -Name `$n -ErrorAction SilentlyContinue
    exit 3
  }
}
Log 'Services arretes : redemarrage de Windows dans 60 s'
& shutdown.exe /r /t 60 /d p:4:1 /c 'Redemarrage mensuel EzGed ControlCenter'
if (`$LASTEXITCODE -ne 0) { Log "ECHEC : shutdown.exe code `$LASTEXITCODE, services relances"; foreach (`$r in `$stopped) { Start-Service -Name `$r -ErrorAction SilentlyContinue }; exit 4 }
exit 0
"@
}

function Write-RebootScript {
  $text = Get-RebootScriptText
  $cur = if (Test-Path $RebootScript) { [IO.File]::ReadAllText($RebootScript) } else { $null }
  if ($cur -ne $text) { [IO.File]::WriteAllText($RebootScript, $text, (New-Object Text.UTF8Encoding($false))) }
}

function Get-RebootTask {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  try { return $svc.GetFolder($RebootTaskFolder).GetTask($RebootTaskName) } catch { return $null }
}

# Creneau lu dans la definition de la tache : "FIRST SUN 23:00".
function ConvertFrom-RebootTaskXml([string]$Xml) {
  $x = [xml]$Xml
  $t = $x.Task.Triggers.CalendarTrigger
  if (-not $t) { return $null }
  $m = $t.ScheduleByMonthDayOfWeek
  if (-not $m) { return $null }
  $w = [string]@($m.Weeks.Week)[0]
  $week = switch ($w) { '1' { 'FIRST' } '2' { 'SECOND' } '3' { 'THIRD' } '4' { 'FOURTH' } 'Last' { 'LAST' } default { $null } }
  $dayName = @($m.DaysOfWeek.ChildNodes | ForEach-Object { $_.LocalName })[0]
  $time = ([string]$t.StartBoundary).Substring(11, 5)
  if (-not $week -or -not $RebootDayXml[$dayName]) { return $null }
  return "$week $($RebootDayXml[$dayName]) $time"
}

function Get-RebootSchedule {
  $task = Get-RebootTask
  if (-not $task) { return $null }
  Write-RebootScript
  $last = $task.LastRunTime
  $next = $task.NextRunTime
  $lastLine = $null
  if (Test-Path $RebootLog) { $lastLine = Get-Content -Path $RebootLog -Tail 1 -ErrorAction SilentlyContinue }
  return [ordered]@{
    schedule   = ConvertFrom-RebootTaskXml $task.Xml
    enabled    = [bool]$task.Enabled
    nextRunAt  = if ($next -and $next.Year -gt 2000) { ConvertTo-IsoDate $next } else { $null }
    lastRunAt  = if ($last -and $last.Year -gt 2000) { ConvertTo-IsoDate $last } else { $null }
    lastResult = if ($last -and $last.Year -gt 2000) { [int]$task.LastTaskResult } else { $null }
    lastLog    = if ($lastLine) { ([string]$lastLine).Substring(0, [Math]::Min(300, ([string]$lastLine).Length)) } else { $null }
  }
}

# Definition de la tache (sans l'enregistrer) : declencheur mensuel "Nieme jour J du mois a HH:MM".
function New-RebootTaskDefinition($Service, [string]$Week, [string]$Day, [string]$Time) {
  $def = $Service.NewTask(0)
  $def.RegistrationInfo.Description = "EzGed ControlCenter : arret propre d'EzGED, Apache et MariaDB puis redemarrage ($Week $Day $Time). Script : $RebootScript"
  $def.RegistrationInfo.Author = 'EzGed ControlCenter'
  $def.Principal.UserId = 'SYSTEM'
  $def.Principal.LogonType = 5
  $def.Principal.RunLevel = 1
  # Creneau manque (serveur eteint) : pas de rattrapage, qui redemarrerait le serveur en pleine journee.
  $def.Settings.StartWhenAvailable = $false
  $def.Settings.DisallowStartIfOnBatteries = $false
  $def.Settings.StopIfGoingOnBatteries = $false
  $def.Settings.ExecutionTimeLimit = 'PT2H'
  $def.Settings.MultipleInstances = 2
  $def.Settings.Enabled = $true
  $trig = $def.Triggers.Create(5)
  $start = (Get-Date).Date.AddHours([int]$Time.Substring(0, 2)).AddMinutes([int]$Time.Substring(3, 2))
  $trig.StartBoundary = $start.ToString('yyyy-MM-ddTHH:mm:ss')
  $trig.DaysOfWeek = $RebootDays[$Day]
  $trig.MonthsOfYear = 4095
  if ($Week -eq 'LAST') { $trig.RunOnLastWeekOfMonth = $true } else { $trig.WeeksOfMonth = $RebootWeeks[$Week] }
  $trig.Enabled = $true
  $act = $def.Actions.Create(0)
  $act.Path = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $act.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$RebootScript`""
  return $def
}

function Set-RebootSchedule([string]$Spec) {
  if ($Spec -notmatch '^(FIRST|SECOND|THIRD|FOURTH|LAST) (MON|TUE|WED|THU|FRI|SAT|SUN) (([01]\d|2[0-3]):[0-5]\d)$') { throw "creneau invalide : $Spec" }
  $week = $Matches[1]; $day = $Matches[2]; $time = $Matches[3]
  Write-RebootScript
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $root = $svc.GetFolder('\')
  try { $folder = $svc.GetFolder($RebootTaskFolder) } catch { $folder = $root.CreateFolder($RebootTaskFolder) }
  $def = New-RebootTaskDefinition $svc $week $day $time
  [void]$folder.RegisterTaskDefinition($RebootTaskName, $def, 6, 'SYSTEM', $null, 5)
  $s = Get-RebootSchedule
  return "Redemarrage planifie ($week $day $time), prochain : $($s.nextRunAt)"
}

function Remove-RebootSchedule {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $folder = $null
  try { $folder = $svc.GetFolder($RebootTaskFolder) } catch { }
  $had = $false
  if ($folder) { try { [void]$folder.GetTask($RebootTaskName); $had = $true } catch { } }
  if ($had) { $folder.DeleteTask($RebootTaskName, 0) }
  if (Test-Path $RebootScript) { Remove-Item $RebootScript -Force }
  if ($had) { return 'Redemarrage mensuel supprime' } else { return 'Aucun redemarrage mensuel planifie' }
}

function Invoke-RemoteActions($Actions, [string]$Token) {
  foreach ($a in @($Actions | Where-Object { $_ -and $_.id })) {
    $ok = $false
    try {
      switch ([string]$a.kind) {
        'restart-service' { $msg = Restart-Monitored ([string]$a.target) }
        'time-resync' { $msg = Invoke-TimeResync }
        'cleanup' { $msg = Invoke-Cleanup ([string]$a.target) }
        'reboot-schedule' { $msg = Set-RebootSchedule ([string]$a.target) }
        'reboot-unschedule' { $msg = Remove-RebootSchedule }
        default { throw "action inconnue : $($a.kind)" }
      }
      $ok = $true
    } catch { $msg = $_.Exception.Message }
    Write-Log ("Action $($a.kind) $($a.target) : " + $(if ($ok) { 'OK ' } else { 'ECHEC ' }) + $msg)
    $body = @{ ok = $ok; message = [string]$msg } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Post -Uri ($cfg.serverUrl.TrimEnd('/') + "/api/agent/actions/$($a.id)/result") `
      -Headers @{ Authorization = "Bearer $Token" } -ContentType 'application/json; charset=utf-8' `
      -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30 @Basic | Out-Null
  }
  if (@($Actions | Where-Object { $_ -and $_.id }).Count) { $state | ConvertTo-Json -Depth 10 | Set-Content -Path $StateFile -Encoding UTF8 }
}

# Redemarrage automatique, si la console l'autorise (page Parametres) : service surveille en demarrage
# automatique, arrete depuis au moins deux rapports, une seule tentative par heure et par service.
# Un service arrete expres pour une maintenance doit donc etre passe en demarrage manuel.
function Invoke-AutoRestart {
  if (-not $state.autoRestart) { return }
  $done = $false
  foreach ($sv in @($report.services | Where-Object { $_ -and $_.status -eq 'Stopped' -and $_.startType -eq 'Auto' })) {
    $since = $state.downSince[$sv.name]
    if (-not $since -or ((Get-Date) - [datetime]$since).TotalSeconds -lt 90) { continue }
    $tried = $state.autoTried[$sv.name]
    if ($tried -and ((Get-Date) - [datetime]$tried).TotalMinutes -lt 60) { continue }
    $state.autoTried[$sv.name] = (Get-Date).ToString('o')
    $ok = $false
    try { $msg = Restart-Monitored $sv.name; $ok = $true } catch { $msg = $_.Exception.Message }
    Write-Log ("Redemarrage automatique $($sv.name) : " + $(if ($ok) { 'OK ' } else { 'ECHEC ' }) + $msg)
    $state.autoPending = @($state.autoPending) + @([ordered]@{ kind = 'restart-service'; target = $sv.name; ok = $ok; message = [string]$msg; at = ConvertTo-IsoDate (Get-Date) })
    $done = $true
  }
  if ($done) { $state | ConvertTo-Json -Depth 10 | Set-Content -Path $StateFile -Encoding UTF8 }
}

# Mise a jour de l'agent proposee par la console : uniquement vers une version superieure,
# script verifie par son empreinte SHA256 et par une analyse syntaxique avant de remplacer celui-ci.
function Update-Agent($Offer, [string]$Token) {
  if ($cfg.autoUpdate -eq $false -or -not $Offer -or -not $Offer.version -or -not $Offer.sha256) { return }
  if ([version]$Offer.version -le [version]$AgentVersion) { return }
  $url = $cfg.serverUrl.TrimEnd('/') + '/api/agent/script'
  $tmp = Join-Path $BaseDir 'ezged-cc-agent.new'
  Invoke-WebRequest -Uri $url -Headers @{ Authorization = "Bearer $Token" } -OutFile $tmp -TimeoutSec 60 -UseBasicParsing
  $sha = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($tmp)
  try { $hash = -join ($sha.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Close() }
  if ($hash -ne ([string]$Offer.sha256).ToLower()) { Remove-Item $tmp -Force; throw "empreinte differente ($hash)" }
  $tokens = $null; $parseErrors = $null
  [void][Management.Automation.Language.Parser]::ParseFile($tmp, [ref]$tokens, [ref]$parseErrors)
  if ($parseErrors.Count) { Remove-Item $tmp -Force; throw "script invalide : $($parseErrors[0].Message)" }
  Move-Item $tmp $PSCommandPath -Force
  Write-Log "Agent mis a jour : $AgentVersion -> $($Offer.version)"
}

# -UseBasicParsing n'existe pas sur Invoke-RestMethod en PowerShell 3.0 (inutile pour du JSON).
$Basic = @{}
if ((Get-Command Invoke-RestMethod).Parameters.ContainsKey('UseBasicParsing')) { $Basic.UseBasicParsing = $true }

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $token = Unprotect-Secret $cfg.tokenProtected
  $resp = Invoke-RestMethod -Method Post -Uri ($cfg.serverUrl.TrimEnd('/') + '/api/agent/report') `
    -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json; charset=utf-8' `
    -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 30 @Basic
  if ($inventoryDue -and $report.inventory) { $state.lastInventory = (Get-Date).ToString('o'); $state.inventoryAgent = $AgentVersion }
  if ($resp.inventoryIntervalMin) { $state.inventoryIntervalMin = [int]$resp.inventoryIntervalMin }
  $state.autoPending = @()
  $state.autoRestart = ($resp.autoRestart -eq $true)
  $state | ConvertTo-Json -Depth 10 | Set-Content -Path $StateFile -Encoding UTF8
} catch {
  Write-Log "ERROR envoi : $($_.Exception.Message)"
  exit 1
}

# Apres l'envoi : un echec de mise a jour ne doit pas empecher le rapport.
Invoke-Safe 'ssl' { Invoke-SslDeploy $resp.sslDeploy $token } | Out-Null
Invoke-Safe 'actions' { Invoke-RemoteActions @($resp.actions) $token } | Out-Null
Invoke-Safe 'autoRestart' { Invoke-AutoRestart } | Out-Null
Invoke-Safe 'update' { Update-Agent $resp.agentUpdate $token } | Out-Null
