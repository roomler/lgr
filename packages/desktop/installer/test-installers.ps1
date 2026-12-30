# FR-20 B59 (#1290): does Windows Installer let Y's installer keep X in previous\ before it removes X?
#
# It builds per-machine test installers with the bundler and the template a release uses, around a stand-in program in
# the shell's place, and installs them AS SYSTEM, as a management tool does. WARNING: -BuildOnly on any machine but a CI
# runner: the rest installs and removes "LGR Desktop" for real, over whatever is there.
#
#   pwsh -File test-installers.ps1 -Out <folder> [-BuildOnly]
#   pwsh -File test-installers.ps1 -Out <folder> -Real <folder with X.exe 0.2.11, Y.exe 0.2.12 and Old.msi>
#
# -Real: the same with two builds of the REAL shell, enrolled at the stub hub, in the MSI a release makes but unsigned,
# and with a released MSI from before this block (`test-real-shell.ps1`).
#
# It needs `cargo tauri` and the crate built (cargo build --release, static CRT).
param([Parameter(Mandatory)][string]$Out, [switch]$BuildOnly, [string]$Real)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path

if (-not $BuildOnly -and $env:GITHUB_ACTIONS -ne 'true') { throw 'It installs LGR Desktop for real: only on a CI runner. Use -BuildOnly here.' }

# --- the installers -------------------------------------------------------------------------------------------------
$env:CARGO_TARGET_DIR = Join-Path $Out 'target'
$release = New-Item -ItemType Directory -Force (Join-Path $env:CARGO_TARGET_DIR 'release')

# The same actions with no InstallExecute after them: what Windows Installer says to the plain order.
$plain = Join-Path $here 'wix/keep-previous.plain.wxs'

# $fragment: 'as shipped' is what tauri.conf.json says and nothing else.
function New-Installer([string]$name, [string]$version, [string]$fragment, [int]$megabytes = 0, [string]$shell = '') {
  $program = Join-Path $release 'lgr-desktop.exe'
  Copy-Item $(if ($shell) { $shell } else { "$here/target/release/stand-in.exe" }) $program -Force
  if ($megabytes) {
    # As large as a real one, and nothing the package could make smaller.
    $bytes = [byte[]]::new($megabytes * 1MB)
    [Random]::new(1).NextBytes($bytes)
    $file = [IO.File]::Open($program, 'Append')
    $file.Write($bytes, 0, $bytes.Length)
    $file.Close()
  }
  # The stand-in's own bytes tell its versions apart.
  if (-not $shell) { Add-Content -LiteralPath $program -Value "stand-in $name" -NoNewline }
  # No fragment: X as it was released before this block (0.1.18), with nothing of its own in its installer.
  $wix = if ($fragment) {
    @{ fragmentPaths = @("../installer/wix/$fragment", '../installer/wix/test-failure.wxs'); featureRefs = @('KeepPreviousVersion', 'TestFailure') }
  } else { @{ fragmentPaths = @(); featureRefs = @() } }
  $config = @{ version = $version }
  if ($fragment -ne 'as shipped') { $config.bundle = @{ windows = @{ wix = $wix } } }
  $config = $config | ConvertTo-Json -Depth 8 -Compress
  $file = Join-Path $Out "$name.json"
  Set-Content -LiteralPath $file -Value $config
  Push-Location "$here/.."
  try { & cargo tauri bundle --bundles msi --config $file 2>&1 | ForEach-Object { "  $_" } | Out-Host } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { throw "the bundler failed for $name ($LASTEXITCODE)" }
  $built = Get-ChildItem (Join-Path $release 'bundle/msi') -Filter "*_$($version)_*.msi" | Select-Object -First 1
  Move-Item $built.FullName (Join-Path $Out "$name.msi") -Force
  Copy-Item $program (Join-Path $Out "$name.exe") -Force
  "built $name ($version)" | Out-Host
}

try {
  (Get-Content -Raw "$here/wix/keep-previous.wxs") -replace '<InstallExecute [^\n]*\n', "`n" -replace 'Before="InstallExecute"', 'Before="RemoveExistingProducts"' | Set-Content $plain
  if ((Get-Content -Raw $plain) -match '<InstallExecute ') { throw 'the plain order still has its InstallExecute' }
  if ($Real) {
    Copy-Item "$Real/Old.msi" "$Out/Old.msi" -Force
    New-Installer 'RealX' '0.2.11' 'as shipped' 0 "$Real/X.exe"
    New-Installer 'RealY' '0.2.12' 'as shipped' 0 "$Real/Y.exe"
    New-Installer 'RealXtest' '0.2.11' 'keep-previous.wxs' 0 "$Real/X.exe"
    # For a lab, where an installer of Y is held or cut off over an X.
    if ($BuildOnly) { New-Installer 'RealYtest' '0.2.12' 'keep-previous.wxs' 0 "$Real/Y.exe" }
  } else {
    New-Installer 'X' '0.0.1' ''
    New-Installer 'Shipped' '0.0.2' 'as shipped'
    New-Installer 'Y' '0.0.2' 'keep-previous.wxs'
    New-Installer 'Yplain' '0.0.2' 'keep-previous.plain.wxs'
    New-Installer 'Z' '0.0.3' 'keep-previous.wxs'
    New-Installer 'Zlarge' '0.0.4' 'keep-previous.wxs' 40
  }
} finally { Remove-Item $plain -ErrorAction SilentlyContinue }

$script:failed = 0
function Check([string]$what, [bool]$holds) {
  if ($holds) { "  ok    $what" } else { "  FAIL  $what"; $script:failed++ }
}

# What a release refuses (`check-msi.ps1`): the DLL is built or it is not, and the bundler says nothing of a fragment
# that no feature names.
function Refused([string]$name, [string]$with, [hashtable]$more = @{}) {
  try { & "$here/check-msi.ps1" -Msi (Join-Path $Out "$name.msi") @more | Out-Host; $why = '' } catch { $why = "$_" }
  "  | $(if ($why) { $why } else { 'not refused' })" | Out-Host
  $(if ($with) { $why -match $with } else { -not $why })
}
if ($Real) {
  Check 'the MSI of this build is one a release takes, but for the signature' ((Refused 'RealX' '') -and (Refused 'RealY' ''))
} else {
  Check 'an MSI as shipped is taken' (Refused 'Shipped' '' @{ Dll = "$here/target/release/lgr_desktop_msi.dll" })
  Check 'with a DLL nobody signed it is not' (Refused 'Shipped' 'not validly signed by G ROX LTD' @{ Publisher = 'G ROX LTD' })
  Check 'with another DLL it is not' (Refused 'Shipped' 'the DLL in it is not' @{ Dll = "$here/target/release/stand-in.exe" })
  Check 'without the fragment it is not' (Refused 'X' 'has no action')
  Check "with the test's own actions it is not" (Refused 'Y' "the test's own actions")
  # The shipped one with one condition changed.
  $windows = New-Object -ComObject WindowsInstaller.Installer
  function Set-Condition([string]$msi, [string]$action, [string]$condition) {
    $db = $windows.OpenDatabase($msi, 1)
    $view = $db.OpenView("UPDATE ``InstallExecuteSequence`` SET ``Condition`` = '$condition' WHERE ``Action`` = '$action'")
    $view.Execute() | Out-Null
    $view.Close() | Out-Null
    $db.Commit() | Out-Null
    foreach ($o in $view, $db) { [Runtime.InteropServices.Marshal]::ReleaseComObject($o) | Out-Null }
  }
  foreach ($a in 'SameFolder', 'AskShell', 'KeepPlan', 'KeepUndo', 'KeepPrevious', 'KeepWhole', 'KeepCommit', 'InstallExecute', 'ForgetPrevious') {
    Copy-Item "$Out/Shipped.msi" "$Out/$a.msi" -Force
    Set-Condition "$Out\$a.msi" $a 'WIX_UPGRADE_DETECTED OR REMOVE'
    Check "with $a on another condition it is not" (Refused $a "$a runs on another condition")
  }
}
if ($script:failed) { throw "$script:failed check(s) failed" }

# The order the linker made of it.
$installer = New-Object -ComObject WindowsInstaller.Installer
foreach ($name in $(if ($Real) { 'RealY' } else { 'Y', 'Yplain' })) {
  $db = $installer.OpenDatabase((Join-Path $Out "$name.msi"), 0)
  $view = $db.OpenView('SELECT `Sequence`, `Action`, `Condition` FROM `InstallExecuteSequence` WHERE `Sequence` > 0 AND `Sequence` < 1700 ORDER BY `Sequence`')
  $view.Execute()
  "--- $name"
  while ($row = $view.Fetch()) { '{0,5} {1,-24} {2}' -f $row.StringData(1), $row.StringData(2), $row.StringData(3) }
  $view.Close()
}
if ($BuildOnly) { return }

# --- the installs, as SYSTEM ----------------------------------------------------------------------------------------
$folder = Join-Path $env:ProgramFiles 'LGR Desktop'

function Same([string]$path, [string]$name) {
  (Test-Path $path) -and (Get-FileHash $path).Hash -eq (Get-FileHash (Join-Path $Out "$name.exe")).Hash
}
function Registered {
  $keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  @(Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -eq 'LGR Desktop' } | ForEach-Object DisplayVersion) -join ','
}
# The line that starts the kept program at a sign-in, after an install that was cut off (`net.rs`).
function Net { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run').'LGR Desktop after an install that was cut off' }
function Kept { @(Get-ChildItem (Join-Path $folder 'previous') -Name -ErrorAction SilentlyContinue) -join ',' }

# A management tool's install: msiexec run by SYSTEM, in session 0, with no screen. $meanwhile: run once it has begun.
function Invoke-AsSystem([string]$label, [string]$arguments, [scriptblock]$meanwhile) {
  $log = Join-Path $Out "$label.log"
  $task = "lgr-b59-$label"
  $action = New-ScheduledTaskAction -Execute 'msiexec.exe' -Argument "$arguments /qn /norestart /l*v `"$log`""
  Register-ScheduledTask -TaskName $task -Action $action -User 'NT AUTHORITY\SYSTEM' -RunLevel Highest -Force | Out-Null
  Start-ScheduledTask -TaskName $task
  if ($meanwhile) { & $meanwhile | Out-Host }
  $until = (Get-Date).AddMinutes(3)
  do {
    Start-Sleep -Milliseconds 500
    $info = Get-ScheduledTaskInfo -TaskName $task
    # 0x41303: it has not run yet. 0x41301: it runs.
  } while ($info.LastTaskResult -in 267011, 267009 -and (Get-Date) -lt $until)
  $code = $info.LastTaskResult
  Unregister-ScheduledTask -TaskName $task -Confirm:$false
  "=== $label`: msiexec $arguments -> $code" | Out-Host
  $lines = @(Get-Content $log)
  $lines | Where-Object { $_ -match 'LGR Desktop: |2613|LogonUser = |was not (updated|installed)|^Action start .*: (SameFolder|AskShell|Keep\w+|Forget\w+|InstallValidate|InstallExecute|RemoveExistingProducts|InstallFiles|InstallFinalize)\.|Executing op: CustomActionSchedule\(Action=(Keep|Forget|Test)\w+|MainEngineThread is returning|Restart Manager|RESTART MANAGER' } |
    ForEach-Object { '  | ' + $_.Substring(0, [Math]::Min(210, $_.Length)) } | Out-Host
  [pscustomobject]@{ Code = $code; Lines = $lines }
}
# The till's user: standard rights, signed in beside the installer's session.
$password = ConvertTo-SecureString "Aa1!$([guid]::NewGuid())" -AsPlainText -Force
New-LocalUser -Name 'b59till' -Password $password | Out-Null
Add-LocalGroupMember -SID 'S-1-5-32-545' -Member 'b59till'
$till = New-Object pscredential "$env:COMPUTERNAME\b59till", $password
$public = New-Item -ItemType Directory -Force (Join-Path $env:PUBLIC 'b59')
icacls $public.FullName /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null

# The installed program as the till's user runs it. Its log is what it saw.
function Start-Till([string]$path, [string]$what) {
  $log = Join-Path $public.FullName "$what-$([guid]::NewGuid().ToString('N')).log"
  $p = Start-Process $path -ArgumentList $what, $log -Credential $till -WorkingDirectory $public.FullName -PassThru
  $until = (Get-Date).AddSeconds(20)
  while (-not (Test-Path $log) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path $log)) { throw "the till's program did not start ($what)" }
  Add-Member -InputObject $p -NotePropertyName Log -NotePropertyValue $log -PassThru
}
function Show-Till($p) { Get-Content $p.Log | ForEach-Object { "  till | $_" } | Out-Host }

# The line at which an action's work was done, not planned.
function At($run, [string]$pattern) {
  for ($i = 0; $i -lt $run.Lines.Count; $i++) { if ($run.Lines[$i] -match $pattern) { return $i } }
  -1
}

"this script runs in session $((Get-Process -Id $PID).SessionId) as $(whoami)"
$exe = Join-Path $folder 'lgr-desktop.exe'
$previous = Join-Path $folder 'previous\lgr-desktop.exe'
if (Test-Path $folder) { throw "$folder is there already" }
if ($Real) {
  . "$here/test-real-shell.ps1"
  if ($script:failed) { throw "$script:failed check(s) failed" }
  'all hold, with the real shell'
  return
}

$run = Invoke-AsSystem 'install-x' "/i `"$Out\X.msi`""
Check 'X is installed' ($run.Code -eq 0 -and (Same $exe 'X') -and (Registered) -eq '0.0.1')
Check 'it was SYSTEM who installed it' ((At $run 'LogonUser = SYSTEM') -ge 0)

$run = Invoke-AsSystem 'plain-order' "/i `"$Out\Yplain.msi`""
Check 'the plain order is refused with 2613' ($run.Code -eq 1603 -and (At $run '\b2613\b') -ge 0)
Check 'and X is untouched, with nothing kept' ((Same $exe 'X') -and (Registered) -eq '0.0.1' -and -not (Test-Path (Join-Path $folder 'previous')))

$run = Invoke-AsSystem 'y-fails' "/i `"$Out\Y.msi`" LGR_TEST_FAIL=1"
Check 'a Y that fails after its files leaves X' ($run.Code -eq 1603 -and (Same $exe 'X') -and (Registered) -eq '0.0.1')
Check 'it had kept X by then, and the rollback took that back' ((At $run 'KeepPrevious: kept') -ge 0 -and (At $run 'KeepUndo: as it was') -ge 0 -and -not (Test-Path (Join-Path $folder 'previous')))

$run = Invoke-AsSystem 'y-over-x' "/i `"$Out\Y.msi`""
Check 'Y is installed, alone' ($run.Code -eq 0 -and (Same $exe 'Y') -and (Registered) -eq '0.0.2')
Check 'X is in previous\, and nothing else' ((Same $previous 'X') -and (Kept) -eq 'lgr-desktop.exe')
Check 'and no line for a cut install is left' (-not (Net))
$kept = At $run 'KeepPrevious: kept'
$removed = At $run 'Action start .*: RemoveExistingProducts\.'
Check "X was kept (log line $kept) before its removal began (line $removed)" ($kept -ge 0 -and $removed -gt $kept)
$whole = At $run 'KeepWhole: the new version is on the disk'
Check "Y was on the disk (line $whole) before the install was done with (line $(At $run 'KeepCommit: done'))" ($whole -gt $removed -and (At $run 'KeepCommit: done') -gt $whole)

$run = Invoke-AsSystem 'z-fails' "/i `"$Out\Z.msi`" LGR_TEST_FAIL=1"
Check 'a Z that fails leaves Y, and X in previous\' ($run.Code -eq 1603 -and (Same $exe 'Y') -and (Same $previous 'X') -and (Kept) -eq 'lgr-desktop.exe')

Check 'with no shell it goes on by itself' ((At $run 'no shell answers, going on') -ge 0)

$shell = Start-Till $exe 'sells'
$run = Invoke-AsSystem 'z-while-it-sells' "/i `"$Out\Z.msi`""
Show-Till $shell
Check 'no install while the till sells' ($run.Code -eq 1603 -and (At $run 'was not updated, .*this till sells now') -ge 0 -and (At $run 'Action start .*: InstallValidate') -lt 0)
Check 'and nothing was changed, nor the shell ended' ((Same $exe 'Y') -and (Same $previous 'X') -and (Registered) -eq '0.0.2' -and -not $shell.HasExited)
$shell | Stop-Process -Force

$shell = Start-Till $exe 'no'
$run = Invoke-AsSystem 'z-not-free' "/i `"$Out\Z.msi`""
Start-Sleep 2
Show-Till $shell
Check 'no install when the shell says so, 7 seconds after it acknowledged' ($run.Code -eq 1603 -and (At $run 'was not updated, .*the till is not free') -ge 0 -and (Same $exe 'Y') -and (Registered) -eq '0.0.2')

# The installer stands still before its first change, as behind a window nobody answers, and the till waits no longer.
$shell = Start-Till $exe 'takes-back'
$run = Invoke-AsSystem 'z-taken-back' "/i `"$Out\Z.msi`" LGR_TEST_WAIT=20"
Start-Sleep 1
Show-Till $shell
Check 'an installer whose word was taken back changes nothing' ($run.Code -eq 1603 -and (At $run 'KeepPrevious FAILED: the till did not wait any longer') -ge 0 -and (Same $exe 'Y') -and (Same $previous 'X') -and (Registered) -eq '0.0.2' -and -not (Net))
Check 'and the till was told so by its own step' ((Get-Content -Raw $shell.Log) -match 'took it back')

# Over a Y that runs and says yes, and an X that runs from previous\, as on a till that went back.
$shell = Start-Till $exe 'yes'
$back = Start-Process $previous -ArgumentList '600' -PassThru
$run = Invoke-AsSystem 'z-over-running-y' "/i `"$Out\Z.msi`""
Start-Sleep 2
Show-Till $shell
"  $($back.Path) in session $($back.SessionId) after the install: $(if ($back.HasExited) { "ended, $($back.ExitCode)" } else { 'still runs' })"
Check 'Z is installed on the word of the shell' ($run.Code -in 0, 3010 -and (At $run 'the shell says go on') -ge 0 -and (Same $exe 'Z') -and (Registered) -eq '0.0.3')
Check "Y is in previous\ (which holds $(Kept))" (Same $previous 'Y')
$seen = Get-Content -Raw $shell.Log
Check 'the shell, which the install did not end, saw it over with Z on the disk' ($seen -match 'installer of 0\.0\.3: GoOn' -and $seen -match 'is over, this still runs, and "[^"]*stand-in Z"')
$back | Where-Object { -not $_.HasExited } | Stop-Process -Force
Start-Sleep 1

$run = Invoke-AsSystem 'uninstall' "/x `"$Out\Z.msi`""
Check 'an uninstall leaves nothing' ($run.Code -eq 0 -and -not (Test-Path $folder) -and (Registered) -eq '')

# A till that went back: X runs from previous\ while the Y that failed there is installed, and no shell answers. Z comes.
$run = Invoke-AsSystem 'x-again' "/i `"$Out\X.msi`""
$run = Invoke-AsSystem 'y-again' "/i `"$Out\Y.msi`""
Check 'Y is over X again' ((Same $exe 'Y') -and (Same $previous 'X'))
$back = Start-Process $previous -ArgumentList '600' -PassThru
# As the shell writes it (`in_use.rs`).
$says = New-Item -ItemType Directory -Force (Join-Path $env:ProgramData 'LGR Desktop')
Set-Content -LiteralPath (Join-Path $says.FullName 'runs-previous') -Value "$((Get-Item $previous).Length) $((Get-Item $exe).Length)" -NoNewline
$run = Invoke-AsSystem 'z-fails-over-a-till-gone-back' "/i `"$Out\Z.msi`" LGR_TEST_FAIL=1"
Check 'a Z that fails leaves Y, and the X that runs' ($run.Code -eq 1603 -and (Same $exe 'Y') -and (Same $previous 'X') -and (Kept) -eq 'lgr-desktop.exe')
$run = Invoke-AsSystem 'z-over-a-till-gone-back' "/i `"$Out\Z.msi`""
Check 'Z is installed, and says that X stays' ($run.Code -in 0, 3010 -and (At $run 'KeepPrevious: this till runs the version in') -ge 0 -and (Same $exe 'Z'))
Check "X, the one that works, is still in previous\ (which holds $(Kept)), and still runs" ((Same $previous 'X') -and (Kept) -eq 'lgr-desktop.exe' -and -not $back.HasExited)
$back | Where-Object { -not $_.HasExited } | Stop-Process -Force
Start-Sleep 1

# A repair, with what an upgrade's actions run on: they are an install's alone. WARNING: `/f` hands no property over.
function Files { (Get-ChildItem $folder -Recurse -File | Get-FileHash | ForEach-Object { "$($_.Path) $($_.Hash)" }) -join "`n" }
$ours = 'Action start .*: (SameFolder|AskShell|Keep\w+|Forget\w+)\.'
$handed = 'MSI \(s\).*PROPERTY CHANGE: Adding WIX_UPGRADE_DETECTED property'
$with = 'REINSTALL=ALL WIX_UPGRADE_DETECTED={00000000-0000-0000-0000-000000000001}'
$before = Files
$run = Invoke-AsSystem 'repair' "/i `"$Out\Z.msi`" $with REINSTALLMODE=a"
Check 'a repair with that property set was one' ($run.Code -eq 0 -and (At $run $handed) -ge 0 -and (At $run 'Action start .*: InstallFiles') -ge 0)
Check 'it asks nobody, keeps nothing and forgets nothing' ((At $run $ours) -lt 0)
Check 'and changes no file' ($before -eq (Files))
$log = Join-Path $public.FullName 'repair-by-the-till.log'
$p = Start-Process msiexec.exe -ArgumentList "/i `"$Out\Z.msi`" $with REINSTALLMODE=a /qn /norestart /l*v `"$log`"" -Credential $till -WorkingDirectory $public.FullName -PassThru -Wait
$run = [pscustomobject]@{ Code = $p.ExitCode; Lines = @(Get-Content $log -ErrorAction SilentlyContinue) }
"=== repair-by-the-till -> $($run.Code), the property $(if ((At $run $handed) -ge 0) { 'set' } else { 'NOT set' }), the files $(if ((At $run 'Action start .*: InstallFiles') -ge 0) { 'gone through' } else { 'NOT reached' })"
$run.Lines | Where-Object { $_ -match 'disallowed|error|MainEngineThread is returning' } | Select-Object -First 8 | ForEach-Object { '  | ' + $_.Substring(0, [Math]::Min(250, $_.Length)) }
Check 'one by the till''s user leaves a log, runs none of them either and changes no file' ($run.Lines.Count -gt 0 -and (At $run $ours) -lt 0 -and $before -eq (Files))
# That the two above show something: the same repair of the same package with other conditions does run them.
# Of the same name, or Windows does not take it for the package it knows (1316).
$open = Join-Path (New-Item -ItemType Directory -Force "$Out/open").FullName 'Z.msi'
Copy-Item "$Out/Z.msi" $open -Force
foreach ($a in 'AskShell', 'KeepUndo', 'KeepPrevious', 'KeepWhole', 'KeepCommit', 'InstallExecute') { Set-Condition $open $a 'WIX_UPGRADE_DETECTED' }
Set-Condition $open 'KeepPlan' 'WIX_UPGRADE_DETECTED OR REMOVE="ALL"'
$run = Invoke-AsSystem 'repair-on-other-conditions' "/i `"$open`" $with REINSTALLMODE=va"
Check 'with other conditions that repair does run them, so it is these that hold' ((At $run $handed) -ge 0 -and (At $run 'KeepPrevious: ') -ge 0)

$word = Get-Content -Raw (Join-Path $says.FullName 'runs-previous')
$run = Invoke-AsSystem 'uninstall-again' "/x `"$Out\Z.msi`""
Check 'an uninstall leaves nothing again' ($run.Code -eq 0 -and -not (Test-Path $folder) -and (Registered) -eq '')

Check 'and touches nothing of the shell''s own in ProgramData' ((Get-Content -Raw (Join-Path $says.FullName 'runs-previous')) -ceq $word)
Remove-Item (Join-Path $says.FullName 'runs-previous')

# Where it goes: where the version installed is, and only under Program Files.
$elsewhere = 'C:\b59 tills\LGR'
$run = Invoke-AsSystem 'y-first-elsewhere' "/i `"$Out\Y.msi`" INSTALLDIR=`"$elsewhere`""
Check 'a first install outside Program Files is refused in words' ($run.Code -eq 1603 -and (At $run 'was not installed, and nothing was changed: .*only under C:\\Program Files, not in C:\\b59 tills\\LGR') -ge 0 -and -not (Test-Path $elsewhere) -and (Registered) -eq '')
$run = Invoke-AsSystem 'x-elsewhere' "/i `"$Out\X.msi`" INSTALLDIR=`"$elsewhere`""
$run = Invoke-AsSystem 'y-over-x-elsewhere' "/i `"$Out\Y.msi`""
Check 'and so is Y over an X there, which is left as it was' ($run.Code -eq 1603 -and (At $run 'was not installed, and nothing was changed: the version installed is in C:\\b59 tills\\LGR') -ge 0 -and (Same "$elsewhere\lgr-desktop.exe" 'X') -and (Registered) -eq '0.0.1' -and -not (Test-Path $folder))
$run = Invoke-AsSystem 'x-elsewhere-uninstall' "/x `"$Out\X.msi`""
# An account with a build of its own: what its installer writes and its uninstaller leaves (`desktop-msi.yml` has the real one).
$own = 'C:\b59 own\LGR Desktop'
New-Item -ItemType Directory -Force $own | Out-Null
Copy-Item "$Out/X.exe" "$own/lgr-desktop.exe"
New-Item -Path 'Registry::HKEY_USERS\S-1-5-18\Software\lgr\LGR Desktop' -Value $own -Force | Out-Null
$run = Invoke-AsSystem 'y-beside-a-build-of-its-own' "/i `"$Out\Y.msi`""
Check 'over the account''s own build it is refused, with the way to do it' ($run.Code -eq 1603 -and (At $run 'was not installed, and nothing was changed: this account has an LGR Desktop of its own in C:\\b59 own\\LGR Desktop.*Uninstall that one first') -ge 0 -and (Same "$own\lgr-desktop.exe" 'X') -and (Registered) -eq '')
Remove-Item "$own/lgr-desktop.exe"
$run = Invoke-AsSystem 'y-after-a-build-of-its-own' "/i `"$Out\Y.msi`""
Check 'and once that one is uninstalled it goes to Program Files, whatever the registry still says' ($run.Code -eq 0 -and (Same $exe 'Y') -and (Registered) -eq '0.0.2' -and -not (Test-Path "$own\lgr-desktop.exe"))
$run = Invoke-AsSystem 'y-after-uninstall' "/x `"$Out\Y.msi`""
Remove-Item 'Registry::HKEY_USERS\S-1-5-18\Software\lgr\LGR Desktop' -Recurse -ErrorAction SilentlyContinue
$chosen = Join-Path $env:ProgramFiles 'Tills\LGR'
$run = Invoke-AsSystem 'x-chosen' "/i `"$Out\X.msi`" INSTALLDIR=`"$chosen`""
$run = Invoke-AsSystem 'y-over-x-chosen' "/i `"$Out\Y.msi`""
Check 'over an X in a folder of its own under Program Files, Y goes there and keeps X there' ($run.Code -eq 0 -and (Same "$chosen\lgr-desktop.exe" 'Y') -and (Same "$chosen\previous\lgr-desktop.exe" 'X') -and (Registered) -eq '0.0.2' -and -not (Test-Path $folder))
$run = Invoke-AsSystem 'y-chosen-uninstall' "/x `"$Out\Y.msi`""
Check 'and an uninstall leaves nothing there' ($run.Code -eq 0 -and -not (Test-Path $chosen) -and (Registered) -eq '')

# Killed midway: Y is gone, and Z's file is not there yet. As after a cut of the power.
$hang = New-Item -ItemType File -Force (Join-Path $public.FullName 'hang')
$run = Invoke-AsSystem 'x-third' "/i `"$Out\X.msi`""
$run = Invoke-AsSystem 'y-third' "/i `"$Out\Y.msi`""
$run = Invoke-AsSystem 'z-cut' "/i `"$Out\Z.msi`" LGR_TEST_HANG=600" {
  $until = (Get-Date).AddSeconds(60)
  while ((Test-Path $exe) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
  Start-Sleep 2
  Get-Process msiexec -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep 2
}
"  the disk holds: $(@(Get-ChildItem $folder -Recurse -Name) -join ', '); registered: $(Registered)"
"  at a sign-in: $(Net)"
Check 'an installer ended midway leaves no program, and Y whole in previous\' (-not (Test-Path $exe) -and (Same $previous 'Y'))
# As a cut of the power can leave it: the new file has its name and its length, and nothing in it.
[IO.File]::WriteAllBytes($exe, [byte[]]::new(300000))
$file, $rest = (Net) -split ' ', 2
Start-Process $file -ArgumentList $rest -Credential $till -WorkingDirectory $public.FullName
Start-Sleep 3
$back = Get-Process lgr-desktop -ErrorAction SilentlyContinue | Where-Object Path -eq $previous
Check "the next sign-in starts it ($($back.Path)) though a file of zeros is installed, with a standard user's rights" ([bool]$back)
Remove-Item $hang.FullName
Get-Process ping -ErrorAction SilentlyContinue | Stop-Process -Force
$run = Invoke-AsSystem 'z-after-the-cut' "/i `"$Out\Z.msi`""
"  after it: $(@(Get-ChildItem $folder -Recurse -Name) -join ', '); registered: $(Registered)"
Check 'the install run again brings Z, and Y stays in previous\' ($run.Code -in 0, 3010 -and (Same $exe 'Z') -and (Same $previous 'Y') -and (Registered) -eq '0.0.3')
Check 'with no line left' (-not (Net))
$back | Where-Object { -not $_.HasExited } | Stop-Process -Force
Start-Sleep 1

# The same a moment later: Z's own file is there, and its install is not done.
$run = Invoke-AsSystem 'uninstall-after-the-cut' "/x `"$Out\Z.msi`""
$run = Invoke-AsSystem 'x-fourth' "/i `"$Out\X.msi`""
$hang = New-Item -ItemType File -Force (Join-Path $public.FullName 'hang-after')
$run = Invoke-AsSystem 'y-cut-after-its-file' "/i `"$Out\Y.msi`" LGR_TEST_HANG=600" {
  $until = (Get-Date).AddSeconds(60)
  while (-not (Get-Process ping -ErrorAction SilentlyContinue) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
  Start-Sleep 1
  Get-Process msiexec -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep 2
}
"  the disk holds: $(@(Get-ChildItem $folder -Recurse -Name) -join ', '); registered: $(Registered)"
Check 'an installer ended after its own file leaves Y there, and X whole in previous\' ((Same $exe 'Y') -and (Same $previous 'X'))
Check 'it had said that the line for a cut is on the disk' ((At $run 'KeepPrevious: kept .*, with the line for a cut on the disk') -ge 0 -and [bool](Net))
Remove-Item $hang.FullName
Get-Process ping -ErrorAction SilentlyContinue | Stop-Process -Force
$run = Invoke-AsSystem 'y-again-after-its-file' "/i `"$Out\Y.msi`""
"  after it: $(@(Get-ChildItem $folder -Recurse -Name) -join ', '); registered: $(Registered)"
Check 'the install run again brings Y, and X, the one that works, is still in previous\, alone' ($run.Code -in 0, 3010 -and (Same $exe 'Y') -and (Same $previous 'X') -and (Kept) -eq 'lgr-desktop.exe' -and (Registered) -eq '0.0.2' -and -not (Net))

# A person with no administrator's rights in the installer, as after a double click.
$log = Join-Path $public.FullName 'z-by-the-till.log'
$p = Start-Process msiexec.exe -ArgumentList "/i `"$Out\Z.msi`" /qn /norestart /l*v `"$log`"" -Credential $till -WorkingDirectory $public.FullName -PassThru -Wait
"=== z-by-the-till -> $($p.ExitCode)"
$lines = @(Get-Content $log -ErrorAction SilentlyContinue)
$lines | Where-Object { $_ -match 'LGR Desktop|error|Action start .*(SameFolder|AskShell)|MainEngineThread is returning' } | Select-Object -Last 15 | ForEach-Object { '  | ' + $_.Substring(0, [Math]::Min(330, $_.Length)) }
Check 'an installer started with a standard user''s rights changes nothing' ($p.ExitCode -ne 0 -and (Same $exe 'Y') -and (Same $previous 'X') -and (Registered) -eq '0.0.2')
"  the words of a double click: $(if ($lines -match 'A double click is not enough') { 'seen' } else { 'NOT seen, Windows refused it before' })"

# As if the power had gone before Y's commit was done, and nobody ran Y again.
$db = $installer.OpenDatabase("$Out\Y.msi", 0)
$view = $db.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductCode''')
$view.Execute()
$code = $view.Fetch().StringData(1)
$view.Close()
Set-Content -LiteralPath "$previous.first" -Value '' -NoNewline
Set-Content -LiteralPath "$previous.by" -Value $code -NoNewline

# How long it takes on a slow PC: a program as large as a real one, and four times as much work as the PC has cores for.
$shell = Start-Till $exe 'yes'
$busy = 1..(4 * [Environment]::ProcessorCount) | ForEach-Object {
  Start-Process pwsh -ArgumentList '-NoProfile', '-Command', "`$b = [byte[]]::new(8MB); while (`$true) { [IO.File]::WriteAllBytes('$Out\busy$_', `$b); foreach (`$i in 1..200000) { `$n = `$i * `$i } }" -PassThru
}
Start-Sleep 5
$run = Invoke-AsSystem 'z-large-on-a-slow-pc' "/i `"$Out\Zlarge.msi`""
$busy | Stop-Process -Force
Show-Till $shell
Check 'an install on a slow PC' ($run.Code -in 0, 3010 -and (Same $exe 'Zlarge'))
Check "what Y's install left behind is not taken for this one's: Y is in previous\, alone (it holds $(Kept))" ((Same $previous 'Y') -and (Kept) -eq 'lgr-desktop.exe')
$shell | Where-Object { -not $_.HasExited } | Stop-Process -Force
Start-Sleep 1
$run = Invoke-AsSystem 'uninstall-last' "/x `"$Out\Zlarge.msi`""
Check 'an uninstall leaves nothing, a third time' ($run.Code -eq 0 -and -not (Test-Path $folder) -and (Registered) -eq '' -and -not (Net))

if ($script:failed) { throw "$script:failed check(s) failed" }
'all hold'
