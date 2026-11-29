#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')][string]$Release,
    [Parameter(Mandatory)][uri]$Origin,
    [ValidateSet('/', '/qiwu/')][string]$Mount = '/qiwu/',
    [string]$DataDirectory = 'C:\QiwuData'
)
$ErrorActionPreference = 'Stop'
$app = 'C:\QiwuApp'
$data = [IO.Path]::GetFullPath($DataDirectory).TrimEnd('\')
$source = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$taskName = 'Qiwu-Portal'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$version = & $node -p 'process.versions.node'
if ($LASTEXITCODE -ne 0 -or ([version]$version).Major -lt 22) { throw 'Node.js 22 or later is required.' }
if ($Origin.Scheme -ne 'https' -or $Origin.AbsolutePath -ne '/' -or $Origin.Query -or $Origin.Fragment -or $Origin.UserInfo) { throw 'Origin must be the public HTTPS origin without a path.' }
function Test-Overlap([string]$a,[string]$b) {
    $a = $a.TrimEnd('\')+'\'; $b = $b.TrimEnd('\')+'\'
    return $a.StartsWith($b,[StringComparison]::OrdinalIgnoreCase) -or $b.StartsWith($a,[StringComparison]::OrdinalIgnoreCase)
}
if ($data -notmatch '^[A-Za-z]:\\.+' -or (Test-Overlap $app $data) -or (Test-Overlap $source $data) -or (Test-Overlap $source $app)) { throw 'Use distinct local directories for the source, service and its data.' }
# Create only new dedicated directories or reuse ones managed by this installer.
function Initialize-PrivateDirectory([string]$path,[string]$marker,[string]$serviceRights) {
    for ($part=[IO.DirectoryInfo]$path; $part; $part=$part.Parent) {
        if ($part.Exists -and ($part.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Reparse point in path: $path" }
        if (Test-Path -LiteralPath (Join-Path $part.FullName '.git')) { throw "Path inside a Git checkout: $path" }
    }
    if (Test-Path -LiteralPath $path) {
        if (-not (Test-Path -LiteralPath (Join-Path $path $marker) -PathType Leaf)) { throw "Select a new dedicated directory: $path" }
        return
    }
    $null = New-Item -ItemType Directory -Path $path
    $acl=New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($spec in @(@('S-1-5-32-544','FullControl'),@('S-1-5-18','FullControl'),@('S-1-5-19',$serviceRights))) {
        $sid=New-Object System.Security.Principal.SecurityIdentifier($spec[0])
        $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,$spec[1],'ContainerInherit, ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $path -AclObject $acl
    [IO.File]::WriteAllText((Join-Path $path $marker),'Qiwu')
}
Initialize-PrivateDirectory $app '.qiwu-app' 'ReadAndExecute'
Initialize-PrivateDirectory $data '.qiwu-data' 'Modify'
$target = Join-Path (Join-Path $app 'releases') $Release
if (Test-Path -LiteralPath $target) { throw 'This release already exists. Use a new release identifier.' }
$state = Join-Path $app 'active.json'
$prior = Join-Path $app 'previous.json'
$entry = Join-Path $app 'start-portal.cjs'
$task = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue
$argsForNode = '"' + $entry + '"'
if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Arguments -ne $argsForNode -or $task.Actions[0].Execute -ne $node -or -not (Test-Path -LiteralPath $state))) { throw 'Existing task does not match this deployment. Inspect it before proceeding.' }
if (-not $task -and (Get-NetTCPConnection -State Listen -LocalPort 4180 -ErrorAction SilentlyContinue)) { throw 'Port 4180 is already occupied.' }
if (Test-Path -LiteralPath $state) {
    $old = Get-Content -Raw -LiteralPath $state | ConvertFrom-Json
    if ($old.data -ne $data) { throw 'Existing service uses a different data directory.' }
}
$null = New-Item -ItemType Directory -Path $target -Force
foreach ($name in 'package.json','public','server','build.mjs') { Copy-Item -LiteralPath (Join-Path $source $name) -Destination $target -Recurse }
Push-Location $target
try {
    & $node build.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Build failed. Active service was not switched.' }
} finally { Pop-Location }
if (-not (Test-Path -LiteralPath $entry)) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'start-portal.cjs') -Destination $entry }
elseif ((Get-FileHash $entry).Hash -ne (Get-FileHash (Join-Path $PSScriptRoot 'start-portal.cjs')).Hash) { throw 'Review the launcher change before upgrading.' }
$next = Join-Path $app ('active-' + [guid]::NewGuid().ToString('N') + '.tmp')
$bytes = New-Object Text.UTF8Encoding($false)
[IO.File]::WriteAllText($next,(@{origin=$Origin.GetLeftPart('Authority');mount=$Mount;data=$data;release=$Release}|ConvertTo-Json -Compress),$bytes)
if ($task) {
    Stop-ScheduledTask -TaskPath '\' -TaskName $taskName
    for ($i=0;$i -lt 50 -and (Get-ScheduledTask -TaskName $taskName -TaskPath '\').State -eq 'Running';$i++) { Start-Sleep -Milliseconds 200 }
    if ((Get-ScheduledTask -TaskName $taskName -TaskPath '\').State -eq 'Running') { throw 'Existing Qiwu task did not stop.' }
}
if (Test-Path -LiteralPath $state) { [IO.File]::Replace($next,$state,$prior) }
else { [IO.File]::Move($next,$state) }
try {
    if (-not $task) {
        $action=New-ScheduledTaskAction -Execute $node -Argument $argsForNode -WorkingDirectory $app
        $trigger=New-ScheduledTaskTrigger -AtStartup
        $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([timespan]::Zero) -RestartCount 4 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
        $localService=(New-Object System.Security.Principal.SecurityIdentifier('S-1-5-19')).Translate([System.Security.Principal.NTAccount]).Value
        $principal=New-ScheduledTaskPrincipal -UserId $localService -LogonType ServiceAccount
        $null = Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal
    }
    Start-ScheduledTask -TaskPath '\' -TaskName $taskName
    $ready=$false
    for ($i=0;$i -lt 20 -and -not $ready;$i++) {
        Start-Sleep -Milliseconds 500
        try {
            $web=[Net.HttpWebRequest]::Create('http://127.0.0.1:4180/api/org/session')
            $web.Host=$Origin.Authority; $web.Timeout=1000; $web.Proxy=$null
            $reply=$web.GetResponse()
            try {
                $reader=New-Object IO.StreamReader($reply.GetResponseStream())
                $json=$reader.ReadToEnd() | ConvertFrom-Json
                $ready = ($null -ne $json -and $json.PSObject.Properties.Name -contains 'user')
            } finally { $reply.Close() }
        } catch { $ready=$false }
    }
    if (-not $ready -or (Get-ScheduledTask -TaskName $taskName -TaskPath '\').State -ne 'Running') { throw 'Gateway did not answer its local health check.' }
} catch {
    $owned = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue
    if ($owned -and $owned.Actions[0].Arguments -eq $argsForNode) { Stop-ScheduledTask -TaskPath '\' -TaskName $taskName }
    if ($task -and (Test-Path -LiteralPath $prior)) {
        Copy-Item -LiteralPath $prior -Destination $state -Force
        Start-ScheduledTask -TaskPath '\' -TaskName $taskName
    }
    throw
}
Write-Output "Qiwu $Release ready on 127.0.0.1:4180. Configure Caddy for $($Origin.GetLeftPart('Authority'))$Mount"
