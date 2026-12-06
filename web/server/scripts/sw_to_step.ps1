# SPDX-License-Identifier: MIT
# Runs in a signed-in Windows desktop session (scheduled task /IT).
# Imports any SOLIDWORKS-supported CAD format and exports a clean STEP AP214 file.
param(
  [Parameter(Mandatory=$true)][string]$InputPath,
  [Parameter(Mandatory=$true)][string]$OutputStep,
  [string]$LogPath = '',
  [string]$SwGuardDir = 'C:\ProgramData\sw-guard'
)

$outDir = Split-Path -Parent $OutputStep
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
if (-not $LogPath) { $LogPath = Join-Path $outDir 'convert.log' }

function Log($m) { "$(Get-Date -Format 'HH:mm:ss') $m" | Out-File $LogPath -Append -Encoding utf8 }
function TouchFlag {
  if ($SwGuardDir -and (Test-Path $SwGuardDir)) {
    Set-Content (Join-Path $SwGuardDir 'mcp.flag') (Get-Date -Format o) -EA SilentlyContinue
  }
}

Log "STAGE:init input=$InputPath output=$OutputStep"

$redist = Get-ChildItem 'C:\Program Files\Dassault Systemes' -Recurse -Filter 'SolidWorks.Interop.sldworks.dll' -EA SilentlyContinue |
  Where-Object { $_.DirectoryName -like '*\api\redist' } | Select-Object -First 1
if (-not $redist) {
  Log 'RESULT:ERROR SolidWorks interop DLLs not found on host'
  exit 2
}
$refs = @(
  "$($redist.DirectoryName)\SolidWorks.Interop.sldworks.dll",
  "$($redist.DirectoryName)\SolidWorks.Interop.swconst.dll"
)
foreach ($r in $refs) { [void][Reflection.Assembly]::LoadFrom($r) }

Add-Type -ReferencedAssemblies ($refs + 'System.Core') -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using SolidWorks.Interop.sldworks;
using SolidWorks.Interop.swconst;

public static class SwToStep {
  public static SldWorks Get() {
    try { return (SldWorks)Marshal.GetActiveObject("SldWorks.Application"); }
    catch { return null; }
  }
  public static bool Up() { return Get() != null; }
  public static int DocCount() {
    var sw = Get();
    if (sw == null) return -1;
    var docs = (object[])sw.GetDocuments();
    return docs == null ? 0 : docs.Length;
  }
  public static void Exit() {
    var sw = Get();
    if (sw != null) sw.ExitApp();
  }
  public static string Convert(string inPath, string outPath, Action<string> log) {
    SldWorks sw = Get();
    if (sw == null) return "ERROR: SOLIDWORKS COM not reachable";
    if (!File.Exists(inPath)) return "ERROR: Input file not found: " + inPath;

    string ext = Path.GetExtension(inPath).ToLowerInvariant();
    var t0 = DateTime.UtcNow;
    ModelDoc2 doc = null;
    int errs = 0, warns = 0;
    int silentRo = (int)(swOpenDocOptions_e.swOpenDocOptions_Silent | swOpenDocOptions_e.swOpenDocOptions_ReadOnly);

    log("STAGE:importing " + ext);
    if (ext == ".sldprt") {
      doc = sw.OpenDoc6(inPath, (int)swDocumentTypes_e.swDocPART, silentRo, "", ref errs, ref warns);
    } else if (ext == ".sldasm") {
      doc = sw.OpenDoc6(inPath, (int)swDocumentTypes_e.swDocASSEMBLY, silentRo, "", ref errs, ref warns);
    } else {
      // Neutral & foreign CAD formats (Parasolid, ACIS, CATIA, Creo, NX, Solid Edge, JT, VDA)
      object impData = null;
      try { impData = sw.GetImportFileData(inPath); } catch { impData = null; }
      doc = (ModelDoc2)sw.LoadFile4(inPath, "r", impData, ref errs);
      if (doc == null) {
        // Fallback for 3D Interconnect formats that prefer OpenDoc6
        int guessType = (ext == ".catproduct" || ext == ".asm")
          ? (int)swDocumentTypes_e.swDocIMPORTED_ASSEMBLY
          : (int)swDocumentTypes_e.swDocIMPORTED_PART;
        int e2 = 0, w2 = 0;
        doc = sw.OpenDoc6(inPath, guessType, silentRo, "", ref e2, ref w2);
        if (doc == null) {
          doc = sw.OpenDoc6(inPath, (int)swDocumentTypes_e.swDocNONE, silentRo, "", ref e2, ref w2);
        }
        if (doc == null) {
          return string.Format("ERROR: Failed to import {0} (LoadFile4 err={1}, OpenDoc6 err={2})", ext, errs, e2);
        }
      }
    }

    if (doc == null) {
      return string.Format("ERROR: OpenDoc6 failed for {0} (err={1}, warn={2})", ext, errs, warns);
    }

    var tLoad = (DateTime.UtcNow - t0).TotalSeconds;
    string title = doc.GetTitle();
    int docType = doc.GetType();
    log(string.Format("INFO:loaded title={0} type={1} errs={2} in {3:F1}s", title, docType, errs, tLoad));

    try {
      // Export STEP AP214 (preserves solid B-Rep, colors, and assembly tree)
      sw.SetUserPreferenceIntegerValue((int)swUserPreferenceIntegerValue_e.swStepAP, 214);
      log("STAGE:exporting");
      var t1 = DateTime.UtcNow;
      int saveErr = 0, saveWarn = 0;
      bool ok = doc.Extension.SaveAs3(
        outPath,
        (int)swSaveAsVersion_e.swSaveAsCurrentVersion,
        (int)swSaveAsOptions_e.swSaveAsOptions_Silent,
        null,
        null,
        ref saveErr,
        ref saveWarn
      );
      var tSave = (DateTime.UtcNow - t1).TotalSeconds;
      log(string.Format("INFO:saved ok={0} err={1} warn={2} in {3:F1}s", ok, saveErr, saveWarn, tSave));
      if (!ok || !File.Exists(outPath)) {
        return string.Format("ERROR: STEP export failed (ok={0}, err={1}, warn={2})", ok, saveErr, saveWarn);
      }
      var len = new FileInfo(outPath).Length;
      if (len < 64) {
        return "ERROR: Exported STEP file is empty (" + len + " bytes)";
      }
      return string.Format("OK bytes={0} load={1:F1}s save={2:F1}s", len, tLoad, tSave);
    } finally {
      try { sw.CloseDoc(title); } catch { }
    }
  }
}
'@

$started = $false
if (-not [SwToStep]::Up()) {
  Log 'STAGE:starting_sw'
  $started = $true
  TouchFlag
  $guard = if ($SwGuardDir) { Join-Path $SwGuardDir 'sw-guard.ps1' } else { '' }
  if ($guard -and (Test-Path $guard)) {
    Start-Process powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $guard)
  } else {
    $swExe = Get-ChildItem 'C:\Program Files\Dassault Systemes' -Recurse -Filter 'SLDWORKS.exe' -EA SilentlyContinue | Select-Object -First 1
    if (-not $swExe) { Log 'RESULT:ERROR SLDWORKS.exe not found'; exit 3 }
    Start-Process $swExe.FullName
  }
  for ($i = 0; $i -lt 120 -and -not [SwToStep]::Up(); $i++) {
    Start-Sleep 5
    TouchFlag
  }
  if (-not [SwToStep]::Up()) {
    Log 'RESULT:ERROR SOLIDWORKS COM not reachable after 10 min'
    exit 3
  }
  Log 'INFO:com_up waiting 20s'
  Start-Sleep 20
} else {
  Log 'INFO:attached_existing_sw'
}

TouchFlag
$beforeDocs = [SwToStep]::DocCount()
Log "INFO:open_docs_before=$beforeDocs"

$rc = 0
try {
  $res = [SwToStep]::Convert($InputPath, $OutputStep, [Action[string]]{ param($m) Log $m; TouchFlag })
  Log "RESULT:$res"
  if (-not $res.StartsWith('OK')) { $rc = 1 }
} catch {
  Log "RESULT:ERROR $($_.Exception.Message)"
  $rc = 1
} finally {
  if ($started -and [SwToStep]::DocCount() -eq 0) {
    Log 'INFO:exiting_sw'
    [SwToStep]::Exit()
  }
  Log "DONE rc=$rc"
}
exit $rc
