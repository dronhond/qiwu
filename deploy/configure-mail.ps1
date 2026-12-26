#Requires -RunAsAdministrator
[CmdletBinding()]
param([ValidateSet('Renew','Backup','Check','Primary')][string]$Action)
$ErrorActionPreference='Stop'
$app='C:\QiwuApp'
$state=Join-Path $app 'active.json'
$active=Get-Content -LiteralPath $state -Encoding UTF8 -Raw | ConvertFrom-Json
if($active.release -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' -or $active.data -notmatch '^[A-Za-z]:\\' -or
   !(Test-Path -LiteralPath (Join-Path $active.data '.qiwu-data'))){throw '请在栖物正式服务器上运行。'}
$source=Join-Path $app "releases\$($active.release)\server"
$target=Join-Path $active.data '.settings\mail.json'
$scheduler=New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$folder=$scheduler.GetFolder('\')
$actions=$folder.GetTask('Qiwu-Portal').Definition.Actions
if($actions.Count -ne 1 -or $actions.Item(1).Arguments -ne '"C:\QiwuApp\start-portal.cjs"'){throw '栖物任务不匹配。'}
$node=$actions.Item(1).Path
if(!(Test-Path -LiteralPath $target -PathType Leaf)){throw '请先按照部署说明初始化 mail.json。'}
foreach($path in @($active.data,(Split-Path $target),$target)){
    if((Get-Item -Force -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint){throw '配置路径不能包含链接。'}
}
foreach($key in 'HOST','PORT','USER','PASSWORD','FROM'){
    foreach($group in 'QIWU_SMTP_','QIWU_SMTP_BACKUP_'){
        if([Environment]::GetEnvironmentVariable($group+$key,'Machine')){throw '系统环境变量会覆盖文件。请先在系统配置中管理发件账号。'}
    }
}
$before=(Get-FileHash -LiteralPath $target).Hash
try{$cfg=Get-Content -LiteralPath $target -Encoding UTF8 -Raw | ConvertFrom-Json}
catch{throw '无法读取现有邮件配置。'}
$primary='QIWU_SMTP_'
$backup='QIWU_SMTP_BACKUP_'

function Test-QiwuMailLogin([string]$path,[string]$prefix){
    Push-Location -LiteralPath $source
    try{
        $result=@'
import {readFileSync} from 'node:fs';
import {smtpTransaction} from './smtp.mjs';
import {nodeSmtpConnect} from './smtp-node.mjs';
try {
  const data=JSON.parse(readFileSync(process.argv[2],'utf8').replace(/^\uFEFF/,''));
  const cfg={};
  for(const field of ['HOST','PORT','USER','FROM','PASSWORD'])cfg['QIWU_SMTP_'+field]=data[process.argv[3]+field];
  await smtpTransaction(cfg,nodeSmtpConnect,null);
} catch(e) {process.exitCode=e.code==='smtp_auth_rejected'?35:1;}
'@ | & $node --input-type=module - $path $prefix
        if($LASTEXITCODE -eq 35){Write-Warning 'SMTP 535，发件服务商拒绝认证。';return $false}
        if($LASTEXITCODE -ne 0){Write-Warning '请检查发件配置、网络和 TLS。';return $false}
        Write-Host '认证通过，未发送邮件。'
        return $true
    }finally{Pop-Location}
}
function Restart-QiwuPortal {
    # TASK_STATE_RUNNING = 4. Use Task Scheduler directly even when CIM is unavailable.
    if($folder.GetTask('Qiwu-Portal').State -eq 4){$folder.GetTask('Qiwu-Portal').Stop(0)}
    for($i=0;$i -lt 50 -and $folder.GetTask('Qiwu-Portal').State -eq 4;$i++){Start-Sleep -Milliseconds 200}
    if($folder.GetTask('Qiwu-Portal').State -eq 4){throw '栖物任务未停止。'}
    $null=$folder.GetTask('Qiwu-Portal').Run($null)
    for($i=0;$i -lt 30;$i++){
        Start-Sleep -Milliseconds 400
        try{
            $req=[Net.HttpWebRequest]::Create('http://127.0.0.1:4180/api/org/session')
            $req.Host=([uri]$active.origin).Authority
            $req.Proxy=$null
            $req.Timeout=1200
            $req.AllowAutoRedirect=$false
            $reply=$req.GetResponse()
            try{
                $reader=New-Object IO.StreamReader($reply.GetResponseStream())
                $body=$reader.ReadToEnd() | ConvertFrom-Json
                if([int]$reply.StatusCode -eq 200 -and $body.PSObject.Properties.Name -contains 'user' -and
                   $folder.GetTask('Qiwu-Portal').State -eq 4){return}
            }finally{$reply.Close()}
        }catch{}
    }
    throw '栖物启动检查失败。'
}
if(!$Action){
    Write-Host '1 更新现有主邮箱授权码    2 设置备用邮箱    3 检查发件认证    4 更换主邮箱'
    $Action=switch(Read-Host '选择操作'){
        '1' {'Renew'}
        '2' {'Backup'}
        '3' {'Check'}
        '4' {'Primary'}
        default {throw '已取消。'}
    }
}
if($Action -eq 'Check'){
    Write-Host '主邮箱'
    $ok=Test-QiwuMailLogin $target $primary
    if($cfg.QIWU_SMTP_BACKUP_HOST){
        Write-Host '备用邮箱'
        $backupOk=Test-QiwuMailLogin $target $backup
        $ok=$ok -and $backupOk
    }else{Write-Host '还未配置备用邮箱。'}
    if(!$ok){throw '有发件账号认证未通过。'}
    return
}
$prefix=$primary
$other=$backup
if($Action -eq 'Backup'){
    if(!(Select-String -LiteralPath (Join-Path $source 'local-settings.mjs') -Pattern 'QIWU_SMTP_BACKUP_' -SimpleMatch -Quiet)){
        throw '当前版本尚不支持备用邮箱，请先升级。'
    }
    $prefix=$backup
    $other=$primary
}
if($Action -ne 'Renew'){
    $server=(Read-Host '邮件服务商的 SMTP 主机名，使用 TLS 465').Trim()
    $sender=(Read-Host '发件邮箱地址').Trim()
    $login=(Read-Host 'SMTP 登录名，回车使用发件邮箱').Trim()
    if(!$login){$login=$sender}
    if(!$server -or !$sender -or $server -notmatch '^[a-zA-Z0-9.-]+$'){throw '请核对主机名和邮箱。'}
    if($cfg.($other+'HOST') -eq $server -and $cfg.($other+'USER') -eq $login){throw '请使用独立发件账号。'}
    $fields=@{HOST=$server;USER=$login;FROM=$sender;PORT='465'}
    foreach($field in $fields.Keys){$cfg | Add-Member -NotePropertyName ($prefix+$field) -NotePropertyValue $fields[$field] -Force}
}
Write-Host ('认证目标  '+$cfg.($prefix+'HOST')+'   '+$cfg.($prefix+'USER'))
$secret=Read-Host '核对目标后输入新的 SMTP 授权码或专用密码，不会回显' -AsSecureString
if(!$secret.Length){throw '未输入授权码。'}
$candidate=$target+'.'+[guid]::NewGuid()+'.tmp'
$prior=$target+'.'+[guid]::NewGuid()+'.bak'
try{
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try{
        $cfg | Add-Member -NotePropertyName ($prefix+'PASSWORD') -NotePropertyValue ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) -Force
        [IO.File]::WriteAllText($candidate,($cfg|ConvertTo-Json -Depth 10 -Compress),(New-Object Text.UTF8Encoding($false)))
    }finally{
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
        $secret.Dispose()
        $cfg=$null
    }
    if(!(Test-QiwuMailLogin $candidate $prefix)){throw '认证失败，未更改当前配置。'}
    if((Get-FileHash -LiteralPath $target).Hash -ne $before -or (Get-Content -LiteralPath $state -Raw -Encoding UTF8 | ConvertFrom-Json).release -ne $active.release){
        throw '配置或版本已变更，请重新运行。'
    }
    [IO.File]::Replace($candidate,$target,$prior)
    try{Restart-QiwuPortal}
    catch{
        [IO.File]::Replace($prior,$target,$candidate)
        Restart-QiwuPortal
        throw '启动检查失败，已恢复原配置。'
    }
    Remove-Item -LiteralPath $prior
    Write-Host '已更新发件配置，栖物服务正常。'
}finally{if(Test-Path -LiteralPath $candidate){Remove-Item -LiteralPath $candidate}}
