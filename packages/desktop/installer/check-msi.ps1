# FR-20 B59 (#1290): refuses a per-machine MSI of LGR Desktop that does not carry its own actions as it should.
#
#   pwsh -File check-msi.ps1 -Msi <file> [-Dll <the DLL it was built with>] [-Publisher <CN>]
#
# The bundler takes a fragment nothing refers to for no fragment at all, and builds an MSI that installs over a till
# that sells. So this reads the MSI that ships: the actions and their order, the DLL inside it, that it needs no C
# runtime and, with -Publisher, that its signature is valid and whose it is. It changes and installs nothing.
param([Parameter(Mandatory)][string]$Msi, [string]$Dll, [string]$Publisher)
$ErrorActionPreference = 'Stop'
$Msi = (Resolve-Path $Msi).Path
$name = Split-Path $Msi -Leaf
function Refuse([string]$why) { throw "$name is refused: $why" }

$work = Join-Path ([IO.Path]::GetTempPath()) "lgr-check-msi-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory $work | Out-Null
$installer = New-Object -ComObject WindowsInstaller.Installer
$db = $installer.OpenDatabase($Msi, 0)
function Rows([string]$sql, [int]$columns) {
  $view = $db.OpenView($sql)
  $view.Execute() | Out-Null
  while ($row = $view.Fetch()) { , @(1..$columns | ForEach-Object { $row.StringData($_) }) }
  $view.Close() | Out-Null
}
try {
  # What each entry of the DLL is run as: 1 = from the Binary table, 0x40 its failure is passed over, 0x400 deferred,
  # 0x100 at the rollback, 0x200 at the commit, 0x800 as SYSTEM.
  $types = [ordered]@{ SameFolder = 1; AskShell = 1; KeepPlan = 1; KeepUndo = 3393; KeepPrevious = 3073; KeepWhole = 3137; KeepCommit = 3649; ForgetPrevious = 3649 }
  $actions = @{}
  foreach ($a in Rows 'SELECT `Action`, `Type`, `Source`, `Target` FROM `CustomAction`' 4) { $actions[$a[0]] = $a }
  foreach ($a in $types.Keys) {
    if (-not $actions[$a]) { Refuse "it has no action $a. Was the fragment left out (bundle.windows.wix in tauri.conf.json)?" }
    if ([int]$actions[$a][1] -ne $types[$a] -or $actions[$a][2] -ne 'LgrDesktopMsi' -or $actions[$a][3] -ne $a) { Refuse "the action $a is not as it should be: $($actions[$a] -join ' | ')" }
  }
  if ($test = @($actions.Keys -like 'Test*')) { Refuse "it carries the test's own actions: $($test -join ', ')" }

  $at = @{}
  foreach ($r in Rows 'SELECT `Action`, `Sequence`, `Condition` FROM `InstallExecuteSequence`' 3) { $at[$r[0]] = $r }
  # Before InstallValidate nothing is changed and no program is closed; X is removed only once it is kept.
  foreach ($order in @('FindRelatedProducts', 'AppSearch', 'SameFolder', 'CostInitialize'), @('AskShell', 'InstallValidate'), @('KeepPlan', 'InstallInitialize', 'KeepUndo', 'KeepPrevious', 'KeepCommit', 'InstallExecute', 'RemoveExistingProducts', 'InstallFiles', 'KeepWhole', 'InstallFinalize'), @('ForgetPrevious', 'InstallFinalize')) {
    foreach ($a in $order) { if (-not $at[$a]) { Refuse "$a does not run at all" } }
    for ($i = 1; $i -lt $order.Count; $i++) {
      if ([int]$at[$order[$i - 1]][1] -ge [int]$at[$order[$i]][1]) { Refuse "$($order[$i - 1]) runs after $($order[$i])" }
    }
  }
  # An install and an uninstall run them, a repair none. ForgetPrevious empties previous\: never in an upgrade.
  $upgrade = 'WIX_UPGRADE_DETECTED AND NOT Installed'
  $when = @{ SameFolder = 'NOT Installed'; KeepPlan = "($upgrade) OR REMOVE=`"ALL`""; ForgetPrevious = 'REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE' }
  foreach ($a in 'AskShell', 'KeepUndo', 'KeepPrevious', 'KeepWhole', 'KeepCommit', 'InstallExecute') { $when[$a] = $upgrade }
  foreach ($a in $when.Keys) { if ($at[$a][2] -cne $when[$a]) { Refuse "$a runs on another condition: $($at[$a][2])" } }
  $properties = @{}
  foreach ($p in Rows 'SELECT `Property`, `Value` FROM `Property`' 2) { $properties[$p[0]] = $p[1] }
  if ($properties.MSIRESTARTMANAGERCONTROL -ne 'Disable') { Refuse 'Windows would close the till for it (MSIRESTARTMANAGERCONTROL)' }
  if ($properties.REBOOT -ne 'ReallySuppress') { Refuse 'Windows could start the PC again (REBOOT)' }

  # The DLL itself, as msiexec takes it out.
  $db.Export('Binary', $work, 'Binary.idt')
  $inside = Join-Path $work 'lgr_desktop_msi.dll'
  Copy-Item (Join-Path $work 'Binary/LgrDesktopMsi.ibd') $inside
  if ($Dll -and (Get-FileHash $inside).Hash -ne (Get-FileHash $Dll).Hash) { Refuse "the DLL in it is not $Dll" }

  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  $dumpbin = & $vswhere -products * -find 'VC\Tools\MSVC\**\bin\Hostx64\x64\dumpbin.exe' | Select-Object -First 1
  if (-not $dumpbin) { throw 'no dumpbin on this machine' }
  # The import table, never a scan for names (`server-release.yml`). It runs inside msiexec, where no C runtime may be.
  $imports = @((& $dumpbin /nologo /dependents $inside) | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '\.dll$' })
  if (-not $imports) { Refuse 'its DLL imports nothing that can be read' }
  if ($crt = @($imports -match '^(vcruntime140(_1)?|msvcp140(_\d)?|ucrtbase|api-ms-win-crt-.+)\.dll$')) { Refuse "its DLL needs the C runtime ($($crt -join ', ')): build it with a static one" }
  $exports = (& $dumpbin /nologo /exports $inside) -join "`n"
  foreach ($a in $types.Keys) { if ($exports -notmatch "(?m)\s$a(\s|$)") { Refuse "its DLL has no $a" } }

  $signature = Get-AuthenticodeSignature $inside
  if ($Publisher) {
    # The CN as an exact part, never a piece of the subject (`install.rs#EXPECTED_PUBLISHER`).
    $subject = "$($signature.SignerCertificate.Subject)"
    if ($signature.Status -ne 'Valid' -or $subject -notmatch ('(^|,\s*)CN="?' + [regex]::Escape($Publisher) + '"?\s*(,|$)')) {
      Refuse "its DLL is not validly signed by $Publisher`: $($signature.Status), '$subject'"
    }
  }
  "$name`: its actions stand in their order, and its DLL ($($signature.Status)) is whole"
} finally {
  foreach ($o in $db, $installer) { [Runtime.InteropServices.Marshal]::ReleaseComObject($o) | Out-Null }
  [GC]::Collect()
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
