# FR-20 B59 (#1290): the part of `test-installers.ps1 -Real` that runs, dot-sourced by it: two builds of the real shell,
# X (0.2.11) and Y (0.2.12), in the till's user's session, enrolled at the stub hub, while SYSTEM installs over them.
# First with the released 0.1.18 for the version before (`Old.msi`): it knows nothing of all this, and it is signed, so the
# start guard's own start of `previous\` is seen too.
# Only on a CI runner: test-installers.ps1 refuses elsewhere.
$hub = 'http://127.0.0.1:4099'
$control = 'http://127.0.0.1:4100/__stub'
$appData = 'C:\Users\b59till\AppData\Local\com.lgr.desktop'
$appLog = "$appData\logs\lgr-desktop.log"

function Version([string]$path) { if (Test-Path $path) { (Get-Item $path).VersionInfo.ProductVersion } else { 'none' } }
function Hub { Invoke-RestMethod "$control/state" }
function Tell-Hub([string]$what, [hashtable]$body) { Invoke-RestMethod "$control/$what" -Method Post -ContentType 'application/json' -Body ($body | ConvertTo-Json) | Out-Null }
function Shells { @(Get-Process lgr-desktop -ErrorAction SilentlyContinue) }
function App-Log { if (Test-Path $appLog) { Get-Content -Raw $appLog } else { '' } }
function Until([int]$seconds, [scriptblock]$holds) {
  $until = (Get-Date).AddSeconds($seconds)
  while (-not (& $holds)) { if ((Get-Date) -gt $until) { return $false }; Start-Sleep -Milliseconds 500 }
  $true
}
function Show([int]$last = 12) {
  "  shells: $((Shells | ForEach-Object { "$($_.Id) $($_.Path)" }) -join '; ')" | Out-Host
  "  disk: $(Version $exe), previous\: $(Version $previous), registered: $(Registered)" | Out-Host
  "  words: $((Hub).words | ForEach-Object { "$($_.runs) says $($_.step) of $($_.version) ($($_.turn.Substring(0, 6)), $($_.seq))" })" | Out-Host
  if (Test-Path $appLog) { Get-Content $appLog | Where-Object { $_ -match 'update:|setup complete|ERROR' } | Select-Object -Last $last | ForEach-Object { "  shell | $_" } | Out-Host }
}
# The last question's words, by its name.
function Words { $h = Hub; $q = @($h.questions)[-1].question; (@($h.words) | Where-Object turn -eq $q | ForEach-Object step | Select-Object -Unique) -join ',' }

# A standard user's WebView2 reads this as an elevated one's does (`desktop-ci.yml`, "Open the debugging port").
$policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
New-Item -Path $policy -Force | Out-Null
New-ItemProperty -Path $policy -Name 'lgr-desktop.exe' -Value '--remote-debugging-port=9222' -PropertyType String -Force | Out-Null

# The till's user, or this script's own where that one can show no window here: said, never passed over.
$script:who = @{ Credential = $till; LoadUserProfile = $true }
function Start-Shell([string]$path, [string[]]$with) {
  $more = $script:who
  if ($with) { $more = $more + @{ ArgumentList = $with } }
  Start-Process $path -WorkingDirectory $public.FullName -PassThru @more
}
# A program of another user shows a window here only if the desktop lets it: everybody may, on this throwaway machine.
Add-Type -Namespace B59 -Name Desk -MemberDefinition @'
[DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
[DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
[DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
[DllImport("user32.dll", SetLastError = true)] static extern bool SetUserObjectSecurity(IntPtr of, ref uint what, IntPtr sd);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, uint revision, out IntPtr sd, IntPtr size);
public static string Open() {
  IntPtr sd; uint dacl = 4;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("D:(A;;GA;;;WD)", 1, out sd, IntPtr.Zero)) return "no descriptor";
  string said = "";
  foreach (IntPtr h in new[] { GetProcessWindowStation(), GetThreadDesktop(GetCurrentThreadId()) })
    said += SetUserObjectSecurity(h, ref dacl, sd) ? "open " : "error " + System.Runtime.InteropServices.Marshal.GetLastWin32Error() + " ";
  return said;
}
'@
# As a person at its first page. Then the version counts as one that works.
function Enrol {
  bun "$here/../../e2e/scripts/desktop-enrol.ts" $hub | Out-Host
  $LASTEXITCODE -eq 0
}
# What there is to read when a shell does not come up.
function Say-Why {
  "  processes: $(@(Get-CimInstance Win32_Process -Filter "Name='lgr-desktop.exe' OR Name='msedgewebview2.exe' OR Name='WerFault.exe'" | ForEach-Object { "$($_.Name) $($_.ProcessId) of $((Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User)" }) -join '; ')" | Out-Host
  "  profiles: $((Get-ChildItem C:\Users -Name) -join ', ')" | Out-Host
  Get-ChildItem C:\Users -Recurse -Force -Filter 'lgr-desktop*.log' -ErrorAction SilentlyContinue | ForEach-Object { "  $($_.FullName)"; Get-Content $_.FullName -Tail 20 | ForEach-Object { "    $_" } } | Out-Host
  Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddMinutes(-5) } -ErrorAction SilentlyContinue | Where-Object { $_.Message -match 'lgr-desktop|webview' } | Select-Object -First 4 | ForEach-Object { "  event: $($_.Message -replace '\s+', ' ')" } | Out-Host
}
function State { if (Test-Path "$appData\update-state.json") { Get-Content -Raw "$appData\update-state.json" | ConvertFrom-Json } }

$stub = Start-Process bun -ArgumentList (Join-Path $here '../../e2e/scripts/desktop-hub-stub.ts') -PassThru -RedirectStandardOutput "$Out/hub.log" -RedirectStandardError "$Out/hub-errors.log"
try {
  Check 'the stub hub is up' (Until 30 { try { (Hub).online } catch { $false } })

  # --- the version before knows nothing of this ---
  $run = Invoke-AsSystem 'old' "/i `"$Out\Old.msi`""
  Check 'the released 0.1.18 is installed' ($run.Code -eq 0 -and (Version $exe) -match '^0\.1\.18')
  "  the desktop: $([B59.Desk]::Open())" | Out-Host
  $errors = Join-Path $public.FullName 'first-start.txt'
  $first = Start-Process $exe -WorkingDirectory $public.FullName -PassThru -RedirectStandardError $errors @who
  # It ends by itself or comes up, and on a slow runner neither within a fixed few seconds.
  Until 60 { $first.HasExited -or (App-Log) -match 'setup complete' } | Out-Null
  if ($first.HasExited) {
    "::warning::a standard user's shell ended at once here (0x$('{0:X8}' -f $first.ExitCode)): the rest runs as $env:USERNAME" | Out-Host
    Get-Content $errors | ForEach-Object { "  | $_" } | Out-Host
    $script:who = @{}
    $appData = "$env:LOCALAPPDATA\com.lgr.desktop"
    $appLog = "$appData\logs\lgr-desktop.log"
    Start-Shell $exe | Out-Null
  }
  Check 'it starts, is enrolled and counts as one that works' ((Until 60 { (App-Log) -match 'setup complete' }) -and (Enrol) -and (Until 90 { (State).lastKnownGood -eq '0.1.18' }))
  if ($script:failed) { Say-Why; return }
  $old = (Shells)[0].Id
  Show

  Tell-Hub 'sells' @{ sells = $true }
  $run = Invoke-AsSystem 'y-over-old' "/i `"$Out\RealY.msi`""
  Check 'its installer hears nobody and goes on, also while that till sells, as before this block' ($run.Code -in 0, 3010 -and (At $run 'no shell answers, going on') -ge 0 -and @((Hub).questions).Count -eq 0)
  Check 'the old shell runs on, beside Y''s file, and is in previous\' ((Shells).Id -contains $old -and (Version $exe) -match '^0\.2\.12' -and (Version $previous) -match '^0\.1\.18')
  Tell-Hub 'sells' @{ sells = $false }

  # Y ends at each start before its page is up: its third start is the way back.
  Shells | Stop-Process -Force
  Start-Sleep 2
  foreach ($n in 1, 2) {
    Start-Shell $exe | Out-Null
    Check "start $n of Y is counted, and ended" (Until 30 { (State).consecutiveFailedStarts -eq $n })
    Shells | Stop-Process -Force
    Start-Sleep 1
  }
  $began = Get-Date
  Start-Shell $exe | Out-Null
  Check 'the third starts 0.1.18 from previous\' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Path -eq $previous })
  "  after $([int]((Get-Date) - $began).TotalSeconds) s" | Out-Host
  Check 'and nobody was asked for rights' (-not (Get-Process consent -ErrorAction SilentlyContinue))
  Check 'the hub hears 0.1.18' (Until 90 { (Hub).lastReport.appVersion -eq '0.1.18' })
  "  its report: $((Hub).lastReport | ConvertTo-Json -Depth 6 -Compress)" | Out-Host
  Show 25
  Shells | Stop-Process -Force
  Start-Sleep 2
  Start-Shell $exe | Out-Null
  Check 'a later start of Y goes there again' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Path -eq $previous })
  $run = Invoke-AsSystem 'x-over-a-till-gone-back-to-old' "/i `"$Out\RealX.msi`""
  Check 'the next installer leaves 0.1.18 in previous\, though that one told it nothing' ($run.Code -in 0, 3010 -and (Version $exe) -match '^0\.2\.11' -and (Version $previous) -match '^0\.1\.18')
  Show
  Shells | Stop-Process -Force
  Start-Sleep 2
  $run = Invoke-AsSystem 'old-uninstall' "/x `"$Out\RealX.msi`""
  Check 'an uninstall leaves nothing of it' ($run.Code -eq 0 -and -not (Test-Path $folder))
  Copy-Item $appLog "$Out/old-shell.log"
  Remove-Item -Recurse -Force $appData

  # --- a person who has the released per-user build in this account ---
  $mine = "$env:LOCALAPPDATA\LGR Desktop"
  function By-Me([string]$label, [string]$arguments) {
    $p = Start-Process msiexec.exe -ArgumentList "$arguments /qn /norestart /l*v `"$Out\$label.log`"" -PassThru -Wait
    $lines = @(Get-Content "$Out\$label.log")
    "=== $label`: msiexec $arguments -> $($p.ExitCode), by $env:USERNAME" | Out-Host
    $lines | Where-Object { $_ -match 'LGR Desktop: |was not (updated|installed)' } | ForEach-Object { '  | ' + $_.Substring(0, [Math]::Min(420, $_.Length)) } | Out-Host
    [pscustomobject]@{ Code = $p.ExitCode; Lines = $lines }
  }
  Start-Process "$Real/OldSetup.exe" -ArgumentList '/S' -Wait
  Check 'the released per-user 0.1.18 is installed' (Until 30 { (Version "$mine\lgr-desktop.exe") -match '^0\.1\.18' })
  $run = By-Me 'real-y-beside-mine' "/i `"$Out\RealY.msi`""
  Check 'over it the MSI is refused, with the way to do it' ($run.Code -eq 1603 -and (At $run 'this account has an LGR Desktop of its own in .*Uninstall that one first') -ge 0 -and (Version "$mine\lgr-desktop.exe") -match '^0\.1\.18' -and -not (Test-Path $folder))
  Start-Process "$mine\uninstall.exe" -ArgumentList '/S' -Wait
  Check 'its uninstaller takes the program away' (Until 60 { -not (Test-Path "$mine\lgr-desktop.exe") })
  "  and leaves in the registry: $((Get-ItemProperty 'HKCU:\Software\lgr\LGR Desktop' -ErrorAction SilentlyContinue).'(default)')" | Out-Host
  $run = By-Me 'real-y-after-mine' "/i `"$Out\RealY.msi`""
  Check 'then the MSI goes to Program Files' ($run.Code -in 0, 3010 -and (Version $exe) -match '^0\.2\.12' -and -not (Test-Path "$mine\lgr-desktop.exe"))
  $run = By-Me 'real-y-mine-uninstall' "/x `"$Out\RealY.msi`""
  Check 'and an uninstall leaves nothing of it' ($run.Code -eq 0 -and -not (Test-Path $folder))

  # --- both know it ---
  $run = Invoke-AsSystem 'real-x' "/i `"$Out\RealX.msi`""
  Check 'X, the real shell, is installed' ($run.Code -eq 0 -and (Version $exe) -match '^0\.2\.11')
  Start-Shell $exe | Out-Null
  Check "and starts, as $(if ($script:who.Credential) { 'a standard user' } else { $env:USERNAME })" (Until 60 { (App-Log) -match 'setup complete' })
  Check 'it is enrolled, and asks to be told whether its till sells' ((Enrol) -and (Until 60 { (Hub).sellsAsked }))
  if (-not (Shells)) { Say-Why; return }
  $x = (Shells)[0].Id
  Show

  Tell-Hub 'sells' @{ sells = $true }
  Start-Sleep 3
  $run = Invoke-AsSystem 'real-y-while-it-sells' "/i `"$Out\RealY.msi`""
  Check 'while the till sells, Y is told to try later, and nobody was asked' ($run.Code -eq 1603 -and (At $run 'was not updated, .*this till sells now') -ge 0 -and @((Hub).questions).Count -eq 0)
  Tell-Hub 'sells' @{ sells = $false }
  Start-Sleep 3

  Tell-Hub 'turn' @{ answer = 'receipt_open' }
  $run = Invoke-AsSystem 'real-y-no' "/i `"$Out\RealY.msi`""
  Show
  Check 'on the hub''s no it is told so too' ($run.Code -eq 1603 -and (At $run 'was not updated, .*the till is not free') -ge 0 -and @((Hub).questions).Count -eq 1)
  Check 'and X runs on, its files untouched' ((Shells).Id -contains $x -and (Version $exe) -match '^0\.2\.11' -and -not (Test-Path $previous))
  Check 'the question that got no yes is given back' (Until 90 { (Words) -eq 'give_back' })

  Tell-Hub 'turn' @{ answer = 'yes' }
  $run = Invoke-AsSystem 'real-y' "/i `"$Out\RealY.msi`""
  Check 'on its yes Y is installed' ($run.Code -in 0, 3010 -and (At $run 'the shell says go on') -ge 0 -and (Version $exe) -match '^0\.2\.12')
  Check 'with X in previous\' ((Version $previous) -match '^0\.2\.11')
  Check 'Y starts by itself, and X is gone' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Id -ne $x })
  Check 'the hub hears `installing`, then `started`, of that question, the last from Y' ((Until 120 { (Words) -eq 'installing,started' }) -and @((Hub).words)[-1].runs -eq '0.2.12')
  Show
  $numbers = @((Hub).questions | ForEach-Object seq)
  Check "each question carries the shell's next number ($($numbers -join ', '))" ($numbers.Count -eq 2 -and $numbers[0] -gt 0 -and $numbers[1] -gt $numbers[0])
  $y = (Shells)[0].Id

  $run = Invoke-AsSystem 'real-fails' "/i `"$Out\RealXtest.msi`" LGR_TEST_FAIL=1"
  Check 'an install that fails leaves Y on the disk, and running' ($run.Code -eq 1603 -and (Version $exe) -match '^0\.2\.12' -and (Until 30 { (App-Log) -match '0\.2\.12 carries on, the installed version is the one that runs' }) -and (Shells).Id -contains $y)
  Check 'and the yes is given back' (Until 120 { (Words) -eq 'installing,give_back' })
  Show

  # As a cut of the power: Y's program is gone, and the next one's is not there yet.
  $hang = New-Item -ItemType File -Force (Join-Path $public.FullName 'hang')
  $run = Invoke-AsSystem 'real-cut' "/i `"$Out\RealXtest.msi`" LGR_TEST_HANG=600" {
    Until 90 { -not (Test-Path $exe) } | Out-Null
    Start-Sleep 2
    Get-Process msiexec -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep 2
  }
  Check 'an install that was cut off leaves no program, and Y whole in previous\' (-not (Test-Path $exe) -and (Version $previous) -match '^0\.2\.12')
  Check 'the shell that ran through it carries on' ((Until 60 { (App-Log) -match '0\.2\.12 carries on, no program that can be read is installed' }) -and (Shells).Id -contains $y)
  Show
  Get-Process ping -ErrorAction SilentlyContinue | Stop-Process -Force
  Remove-Item $hang.FullName
  Shells | Stop-Process -Force
  Start-Sleep 2
  $file, $rest = (Net) -split ' ', 2
  Start-Shell $file $rest | Out-Null
  Check 'the next sign-in starts the kept Y, the real one' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Path -eq $previous })
  Check 'and it says that it runs from there' (Until 60 { Test-Path (Join-Path $env:ProgramData 'LGR Desktop\runs-previous') })
  Check 'and is heard' (Until 90 { (Hub).presenceSockets -ge 1 })
  Start-Sleep 5
  Show

  $asked = @((Hub).questions).Count
  $run = Invoke-AsSystem 'real-after-the-cut' "/i `"$Out\RealXtest.msi`""
  Check 'the install run again asks the shell in previous\, and goes on' ($run.Code -in 0, 3010 -and @((Hub).questions).Count -gt $asked -and (Version $exe) -match '^0\.2\.11')
  Check 'which starts the installed one, and leaves' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Path -eq $exe })
  Check 'Y, the one that worked, is still in previous\, and no line is left' ((Version $previous) -match '^0\.2\.12' -and -not (Net))
  Check 'the hub hears of it from the installed one' ((Until 120 { (Words) -eq 'installing,started' }) -and @((Hub).words)[-1].runs -eq '0.2.11')
  Show 25

  # The uninstaller of the per-user build takes the sign-in entry and leaves the settings: a start writes it again.
  $sid = if ($script:who.Credential) { (Get-LocalUser 'b59till').SID.Value } else { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
  $ofUser = "Registry::HKEY_USERS\$sid\SOFTWARE\Microsoft\Windows\CurrentVersion"
  function Entry { (Get-ItemProperty "$ofUser\Run" -ErrorAction SilentlyContinue).'LGR Desktop' }
  function Start-Again {
    $before = [regex]::Matches((App-Log), 'setup complete').Count
    Shells | Stop-Process -Force
    Start-Sleep 2
    Start-Shell $exe | Out-Null
    Until 60 { [regex]::Matches((App-Log), 'setup complete').Count -gt $before }
  }
  Check 'nothing starts it at a sign-in while the settings do not ask for it' (-not (Entry))
  $settings = Get-Content -Raw "$appData\settings.json" | ConvertFrom-Json
  $settings.autostart = $true
  $settings | ConvertTo-Json -Depth 6 | Set-Content "$appData\settings.json" -NoNewline
  Check 'once they do, its next start writes the missing entry' ((Start-Again) -and (Entry) -eq "$exe ")
  "  the entry: $(Entry)" | Out-Host
  Remove-ItemProperty "$ofUser\Run" -Name 'LGR Desktop' -ErrorAction SilentlyContinue
  New-Item -Path "$ofUser\Explorer\StartupApproved\Run" -Force | Out-Null
  New-ItemProperty -Path "$ofUser\Explorer\StartupApproved\Run" -Name 'LGR Desktop' -PropertyType Binary -Value ([byte[]](3, 0, 0, 0, 74, 28, 94, 11, 33, 122, 220, 1)) -Force | Out-Null
  Check 'and not where a person switched it off in Windows' ((Start-Again) -and -not (Entry))

  Shells | Stop-Process -Force
  Start-Sleep 2
  $run = Invoke-AsSystem 'real-uninstall' "/x `"$Out\RealXtest.msi`""
  Check 'an uninstall leaves nothing' ($run.Code -eq 0 -and -not (Test-Path $folder) -and (Registered) -eq '')
} finally {
  if (Test-Path $appLog) { Copy-Item $appLog "$Out/real-shell.log" }
  $stub | Stop-Process -Force
}
