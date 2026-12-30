# FR-20 B59 (#1290): the part of `test-installers.ps1 -Real` that runs, dot-sourced by it: two builds of the real shell,
# X (0.0.11) and Y (0.0.12), in the till's user's session, enrolled at the stub hub, while SYSTEM installs over them.
# Only on a CI runner: test-installers.ps1 refuses elsewhere.
$hub = 'http://127.0.0.1:4099'
$control = 'http://127.0.0.1:4100/__stub'
$appLog = "C:\Users\b59till\AppData\Local\com.lgr.desktop\logs\lgr-desktop.log"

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

$stub = Start-Process bun -ArgumentList (Join-Path $here '../../e2e/scripts/desktop-hub-stub.ts') -PassThru -RedirectStandardOutput "$Out/hub.log" -RedirectStandardError "$Out/hub-errors.log"
try {
  Check 'the stub hub is up' (Until 30 { try { (Hub).online } catch { $false } })

  $run = Invoke-AsSystem 'real-x' "/i `"$Out\RealX.msi`""
  Check 'X, the real shell, is installed' ($run.Code -eq 0 -and (Version $exe) -match '^0\.0\.11')
  Start-Process $exe -Credential $till -LoadUserProfile -WorkingDirectory $public.FullName
  Check 'and starts as a standard user' (Until 60 { (App-Log) -match 'setup complete' })
  bun "$here/enrol-real-shell.ts" $hub | Out-Host
  Check 'it is enrolled, and asks to be told whether its till sells' ($LASTEXITCODE -eq 0 -and (Until 60 { (Hub).sellsAsked }))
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
  Check 'and X runs on, its files untouched' ((Shells).Id -contains $x -and (Version $exe) -match '^0\.0\.11' -and -not (Test-Path $previous))
  Check 'the question that got no yes is given back' (Until 90 { (Words) -eq 'give_back' })

  Tell-Hub 'turn' @{ answer = 'yes' }
  $run = Invoke-AsSystem 'real-y' "/i `"$Out\RealY.msi`""
  Check 'on its yes Y is installed' ($run.Code -in 0, 3010 -and (At $run 'the shell says go on') -ge 0 -and (Version $exe) -match '^0\.0\.12')
  Check 'with X in previous\' ((Version $previous) -match '^0\.0\.11')
  Check 'Y starts by itself, and X is gone' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Id -ne $x })
  Check 'the hub hears `installing`, then `started`, of that question, the last from Y' ((Until 120 { (Words) -eq 'installing,started' }) -and @((Hub).words)[-1].runs -eq '0.0.12')
  Show
  $numbers = @((Hub).questions | ForEach-Object seq)
  Check "each question carries the shell's next number ($($numbers -join ', '))" ($numbers.Count -eq 2 -and $numbers[0] -gt 0 -and $numbers[1] -gt $numbers[0])
  $y = (Shells)[0].Id

  $run = Invoke-AsSystem 'real-fails' "/i `"$Out\RealXtest.msi`" LGR_TEST_FAIL=1"
  Check 'an install that fails leaves Y on the disk, and running' ($run.Code -eq 1603 -and (Version $exe) -match '^0\.0\.12' -and (Until 30 { (App-Log) -match '0\.0\.12 carries on, the installed version is the one that runs' }) -and (Shells).Id -contains $y)
  Check 'and the yes is given back' (Until 120 { (Words) -eq 'installing,give_back' })
  Show

  # As a cut of the power: Y's program is gone, and the next one's is not there yet.
  $hang = New-Item -ItemType File -Force (Join-Path $public.FullName 'hang')
  $run = Invoke-AsSystem 'real-cut' "/i `"$Out\RealXtest.msi`" LGR_TEST_HANG=1" {
    Until 90 { -not (Test-Path $exe) } | Out-Null
    Start-Sleep 2
    Get-Process msiexec -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep 2
  }
  Check 'an install that was cut off leaves no program, and Y whole in previous\' (-not (Test-Path $exe) -and (Version $previous) -match '^0\.0\.12')
  Check 'the shell that ran through it carries on' ((Until 60 { (App-Log) -match '0\.0\.12 carries on, no program that can be read is installed' }) -and (Shells).Id -contains $y)
  Show
  Get-Process ping -ErrorAction SilentlyContinue | Stop-Process -Force
  Remove-Item $hang.FullName
  Shells | Stop-Process -Force
  Start-Sleep 2
  $file, $rest = (Net) -split ' ', 2
  Start-Process $file -ArgumentList $rest -Credential $till -LoadUserProfile -WorkingDirectory $public.FullName
  Check 'the next sign-in starts the kept Y, the real one' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Path -eq $previous })
  Check 'and it says that it runs from there' (Until 60 { Test-Path (Join-Path $env:ProgramData 'LGR Desktop\runs-previous') })
  Check 'and is heard' (Until 90 { (Hub).presenceSockets -ge 1 })
  Start-Sleep 5
  Show

  $asked = @((Hub).questions).Count
  $run = Invoke-AsSystem 'real-after-the-cut' "/i `"$Out\RealXtest.msi`""
  Check 'the install run again asks the shell in previous\, and goes on' ($run.Code -in 0, 3010 -and @((Hub).questions).Count -gt $asked -and (Version $exe) -match '^0\.0\.11')
  Check 'which starts the installed one, and leaves' (Until 60 { (Shells).Count -eq 1 -and (Shells)[0].Path -eq $exe })
  Check 'Y, the one that worked, is still in previous\, and no line is left' ((Version $previous) -match '^0\.0\.12' -and -not (Net))
  Check 'the hub hears of it from the installed one' ((Until 120 { (Words) -eq 'installing,started' }) -and @((Hub).words)[-1].runs -eq '0.0.11')
  Show 25

  Shells | Stop-Process -Force
  Start-Sleep 2
  $run = Invoke-AsSystem 'real-uninstall' "/x `"$Out\RealXtest.msi`""
  Check 'an uninstall leaves nothing' ($run.Code -eq 0 -and -not (Test-Path $folder) -and (Registered) -eq '')
} finally {
  if (Test-Path $appLog) { Copy-Item $appLog "$Out/real-shell.log" }
  $stub | Stop-Process -Force
}
