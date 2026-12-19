<#
.SYNOPSIS
    Hides every system pointer shape while Clippy rides the pointer (Mode on:
    Clippy himself is the pointer), or puts the user's own back (Mode off).
.PARAMETER Mode
    on  - every standard pointer shape becomes the given (invisible) .cur.
    off - SPI_SETCURSORS: reloads the user's own cursor scheme, whatever it is.
.PARAMETER Cursor
    The .cur every shape becomes.
#>
param(
    [Parameter(Mandatory = $true)][ValidateSet('on', 'off')][string]$Mode,
    [string]$Cursor = ""
)

$ErrorActionPreference = 'Stop'
try {
    if (-not ('ClippyTaskPointer' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ClippyTaskPointer {
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr LoadCursorFromFileW(string file);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetSystemCursor(IntPtr cursor, uint id);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool SystemParametersInfoW(uint action, uint param, IntPtr data, uint winIni);
}
'@
    }
    if ($Mode -eq 'on') {
        if (-not [System.IO.File]::Exists($Cursor)) { throw "cursor file not found: $Cursor" }
        # Every OCR_* shape: normal, ibeam, wait, cross, up, the four sizes, size-all, no, hand, app-starting, help.
        $ids = 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651
        foreach ($id in $ids) {
            # SetSystemCursor takes ownership of the handle: each id gets its own, freshly loaded.
            $h = [ClippyTaskPointer]::LoadCursorFromFileW($Cursor)
            if ($h -eq [IntPtr]::Zero) { throw "LoadCursorFromFileW failed for $Cursor" }
            if (-not [ClippyTaskPointer]::SetSystemCursor($h, [uint32]$id)) { throw "SetSystemCursor failed for $id" }
        }
    } else {
        if (-not [ClippyTaskPointer]::SystemParametersInfoW(0x0057, 0, [IntPtr]::Zero, 0)) { throw "SPI_SETCURSORS failed" }
    }
    [Console]::Out.Write((@{ success = $true; mode = $Mode } | ConvertTo-Json -Compress))
} catch {
    [Console]::Out.Write((@{ success = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
    exit 1
}
