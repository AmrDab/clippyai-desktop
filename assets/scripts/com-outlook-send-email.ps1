# com-outlook-send-email.ps1
# Sends an email via Outlook COM. Requires Outlook installed + signed in.
#
# v0.11.22 — Accepts subject + body as base64-encoded UTF-8 to bypass
# PowerShell's command-line tokenizer. Multi-line bodies (\n\n), em-dashes,
# smart quotes, and other Unicode were previously truncated when passed as
# raw -body args because the OS-level command line splits on newlines.
# Old -subject/-body params kept for back-compat in case any caller hasn't
# updated; they trigger a deprecation warning to stderr.
#
# Args:
#   -to            (required, comma-separated)
#   -subjectB64    (preferred) base64-encoded UTF-8 subject
#   -bodyB64       (preferred) base64-encoded UTF-8 body
#   -subject       (deprecated) raw subject
#   -body          (deprecated) raw body
#   -cc            (optional, comma-separated)
#   -attachments   (optional, comma-separated absolute paths)
#
#   -verifySec     (optional, default 12) how long to look for the message in Sent Items
#   -DryRun        (tests only) build the MailItem, discard it, never call Send()
#
# Outputs JSON on the last line. Always emits {ok:true,...} or {ok:false,error:...}.
# v0.24 - ok:true carries verified (found in Sent Items) + verifiedVia.

param(
    [string]$to = "",
    [string]$subject = "",
    [string]$body = "",
    [string]$subjectB64 = "",
    [string]$bodyB64 = "",
    [string]$cc = "",
    [string]$attachments = "",
    [int]$verifySec = 12,
    [switch]$DryRun
)

function Out-Result($obj) {
    Write-Output ($obj | ConvertTo-Json -Compress -Depth 3)
}

function Fail($msg) {
    Out-Result @{ ok = $false; error = $msg }
    exit 1
}

# Decode base64 inputs if provided (preferred path)
if ($subjectB64) {
    try {
        $subject = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($subjectB64))
    } catch {
        Fail "subjectB64 decode failed: $($_.Exception.Message)"
    }
}
if ($bodyB64) {
    try {
        $body = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($bodyB64))
    } catch {
        Fail "bodyB64 decode failed: $($_.Exception.Message)"
    }
}

if ([string]::IsNullOrWhiteSpace($to)) { Fail "to is required" }
if ([string]::IsNullOrWhiteSpace($subject)) { Fail "subject is required (or subjectB64)" }
if ([string]::IsNullOrWhiteSpace($body)) { Fail "body is required (or bodyB64)" }

# v0.11.29 — pre-flight: distinguish absent-Outlook from new-Outlook (olk.exe)
# so the model gets an actionable error instead of "Outlook may not be installed"
# when the user clearly has Outlook just not the COM-capable build.
. "$PSScriptRoot\_outlook-com-precheck.ps1"
$check = Test-OutlookComAvailable
if (-not $check.available) { Fail-Outlook $check }

$outlook = $null
$mail = $null
try {
    $outlook = New-Object -ComObject Outlook.Application -ErrorAction Stop
    $mail = $outlook.CreateItem(0)  # 0 = olMailItem
    $mail.To = $to
    $mail.Subject = $subject
    $mail.Body = $body
    if (-not [string]::IsNullOrWhiteSpace($cc)) { $mail.CC = $cc }
    if (-not [string]::IsNullOrWhiteSpace($attachments)) {
        foreach ($p in $attachments.Split(',')) {
            $ap = $p.Trim()
            if ($ap -and (Test-Path $ap)) { $mail.Attachments.Add($ap) | Out-Null }
        }
    }
    if ($DryRun) {
        try { $mail.Close(1) } catch { }  # 1 = olDiscard
        Out-Result @{ ok = $true; to = $to; subject = $subject; sent = $false; dryRun = $true }
        return  # before Send(); finally still releases the COM objects
    }
    $sendStart = (Get-Date).AddSeconds(-30)
    $mail.Send()

    # v0.24 (plan sec. 3.6) - verify instead of trusting Send(): Send() only
    # queues the item in the Outbox. Poll Sent Items (olFolderSentMail = 5)
    # for a just-sent item with this subject (newest few, to tolerate a
    # concurrent send).
    $verified = $false
    try {
        $sentFolder = $outlook.GetNamespace("MAPI").GetDefaultFolder(5)
        $deadline = (Get-Date).AddSeconds($verifySec)
        while (-not $verified -and (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 700
            try {
                $items = $sentFolder.Items
                $items.Sort("[SentOn]", $true)
                $item = $items.GetFirst()
                $n = 0
                while ($item -and $n -lt 3) {
                    if ($item.Subject -eq $subject -and $item.SentOn -ge $sendStart) { $verified = $true; break }
                    $item = $items.GetNext()
                    $n++
                }
            } catch { }
        }
    } catch { }

    Out-Result @{
        ok = $true
        to = $to
        subject = $subject
        sent = $true
        verified = $verified
        verifiedVia = if ($verified) { 'sent_items' } else { 'not_in_sent_items' }
    }
} catch {
    Fail "outlook_send_email failed: $($_.Exception.Message). Outlook may not be installed or signed in."
} finally {
    if ($mail) { [System.Runtime.Interopservices.Marshal]::ReleaseComObject($mail) | Out-Null }
    if ($outlook) { [System.Runtime.Interopservices.Marshal]::ReleaseComObject($outlook) | Out-Null }
}
