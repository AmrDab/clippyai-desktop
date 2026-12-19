<#
.SYNOPSIS
    Turns the system mouse pointer into Clippy's (Mode on) or back into the
    user's own (Mode off) while a task runs.
.PARAMETER Mode
    on  - the normal arrow and the hand pointer become the given .cur files.
    off - SPI_SETCURSORS: reloads the user's own cursor scheme, whatever it is.
.PARAMETER Arrow
    .cur for OCR_NORMAL (the arrow).
.PARAMETER Hand
    .cur for OCR_HAND (the link hand).
#>
param(
    [Parameter(Mandatory = $true)][ValidateSet('on', 'off')][string]$Mode,
    [string]$Arrow = "",
    [string]$Hand = ""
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
        # SetSystemCursor takes ownership of the handle: each id gets its own, freshly loaded.
        foreach ($pair in @(@(32512, $Arrow), @(32649, $Hand))) {
            if (-not [System.IO.File]::Exists($pair[1])) { throw "cursor file not found: $($pair[1])" }
            $h = [ClippyTaskPointer]::LoadCursorFromFileW($pair[1])
            if ($h -eq [IntPtr]::Zero) { throw "LoadCursorFromFileW failed for $($pair[1])" }
            if (-not [ClippyTaskPointer]::SetSystemCursor($h, [uint32]$pair[0])) { throw "SetSystemCursor failed for $($pair[0])" }
        }
    } else {
        if (-not [ClippyTaskPointer]::SystemParametersInfoW(0x0057, 0, [IntPtr]::Zero, 0)) { throw "SPI_SETCURSORS failed" }
    }
    [Console]::Out.Write((@{ success = $true; mode = $Mode } | ConvertTo-Json -Compress))
} catch {
    [Console]::Out.Write((@{ success = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
    exit 1
}
