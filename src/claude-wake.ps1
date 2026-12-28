# The Windows side of claude-wake.swift: start the first Desktop turn. Never put
# review data, paths or peer text in the UI. Measured with Claude Desktop
# 19.56994: UI Automation writes and sends without keyboard or focus, but both
# bring Claude to the front.
# (ASCII only: Windows PowerShell reads a file without a BOM as ANSI)
$ErrorActionPreference = 'Stop'

function Refuse($reason) { [Console]::Error.Write($reason); exit 1 }
trap { if ($prompt) { ClearOwn }; Refuse "$($_.Exception.Message)" }

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Bridge -Name Native -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct LastInput { public uint Size; public uint Time; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
[DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)] static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int what, out IntPtr buffer, out int bytes);
[DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
// (0 when it can't be told: taken for in use)
public static uint IdleMs() {
    LastInput info = new LastInput();
    info.Size = 8;
    return GetLastInputInfo(ref info) ? unchecked((uint)Environment.TickCount - info.Time) : 0;
}
// WTSSessionInfoEx (25) of this session: SessionFlags, at 16, is 0 when locked
public static bool Locked() {
    IntPtr buffer; int bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, -1, 25, out buffer, out bytes)) return false;
    try { return bytes >= 20 && Marshal.ReadInt32(buffer, 16) == 0; } finally { WTSFreeMemory(buffer); }
}
'@

function DeferIfLocked {
    if (![Bridge.Native]::Locked()) { return }
    if ($prompt) { ClearOwn }
    [Console]::Error.Write('Unlock the computer before starting a Claude Desktop turn.')
    exit 75
}
# Claude Desktop's own processes: the Claude Code CLI is a claude.exe too
function DesktopIds {
    Get-Process -Name Claude -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -match '\\WindowsApps\\[^\\]*Claude[^\\]*\\|\\AnthropicClaude\\' } |
        ForEach-Object { $_.Id }
}

DeferIfLocked
# (longer than on macOS: focus isn't given back here)
function InUse { [Bridge.Native]::IdleMs() -lt 10000 }
$idleCheck = $args[0] -ceq '--check-idle'
if ($idleCheck -and (InUse)) { exit 75 }
if ($idleCheck -or $args[0] -ceq '--check') {
    if (@(DesktopIds).Count) { 'running' } else { 'closed' }
    exit 0
}
if ($args.Count -ne 3) { Refuse 'Claude Desktop unavailable.' }
$expected = 'https://claude.ai/epitaxy/' + $args[0]
$background = $args[2] -ceq 'background'
if (!$args[1].StartsWith('Agent review bridge connection check [') -or $args[1].Contains("`n")) { Refuse 'Invalid probe.' }
$prompt = $args[1]

$promptLabels = '^(Prompt|Message|Reply|\u0130stem|Mesaj|Yan\u0131t|Mensaje|Nachricht|Messaggio|Mensagem|\u0421\u043e\u043e\u0431\u0449\u0435\u043d\u0438\u0435|\u30d7\u30ed\u30f3\u30d7\u30c8|\u30e1\u30c3\u30bb\u30fc\u30b8|\u63d0\u793a|\u6d88\u606f|\uba54\uc2dc\uc9c0)$'
$sendLabels = '^(Send|Send message|Submit|G\u00f6nder|Enviar|Senden|Envoyer|Invia|\u041e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c|\u9001\u4fe1|\u53d1\u9001|\uc804\uc1a1)$'
$element = [Windows.Automation.AutomationElement]
$control = [Windows.Automation.ControlType]
$valueOf = [Windows.Automation.ValuePattern]::Pattern

function Items($parent, $kind) {
    $parent.FindAll('Descendants', (New-Object Windows.Automation.PropertyCondition($element::ControlTypeProperty, $kind)))
}
# The chat's composer as it is now, or nothing when it can't be told: another
# chat, an unknown translation, two of something. Found anew each time, since
# elements go stale when the page is drawn again.
function Look {
    try {
        $ids = @(DesktopIds)
        $pages = @(foreach ($window in $element::RootElement.FindAll('Children', [Windows.Automation.Condition]::TrueCondition)) {
            if ($ids -notcontains $window.Current.ProcessId) { continue }
            foreach ($page in (Items $window ($control::Document))) {
                $url = $null
                if ($page.TryGetCurrentPattern($valueOf, [ref]$url) -and $url.Current.Value -ceq $expected) { $page }
            }
        })
        if ($pages.Count -ne 1) { return }
        $boxes = @(Items $pages[0] ($control::Edit) | Where-Object { $_.Current.Name -cmatch $promptLabels })
        # (no Send while the composer is empty)
        $sends = @(Items $pages[0] ($control::Button) | Where-Object { $_.Current.Name -cmatch $sendLabels })
        if ($boxes.Count -ne 1 -or $sends.Count -gt 1) { return }
        $box = $boxes[0].GetCurrentPattern($valueOf)
        if ($null -eq $box.Current.Value) { return }
        @{ box = $box; text = $box.Current.Value; send = $sends[0]; ready = ($sends.Count -eq 1 -and $sends[0].Current.IsEnabled) }
    } catch { }
}
# (an empty composer reads as one line break)
function Blank($text) { $text -cin '', "`n" }
# Only our own text, never what someone typed
function ClearOwn {
    $ui = Look
    if ($ui -and $ui.box.Current.Value -ceq $prompt) { try { $ui.box.SetValue('') } catch { } }
}
function DeferIfInUse {
    if ($background -and (InUse)) { ClearOwn; exit 75 }
}
function WaitFor($seconds, $test) {
    $until = (Get-Date).AddSeconds($seconds)
    do {
        Start-Sleep -Milliseconds 150
        DeferIfLocked
        $ui = Look
        if ($ui -and (& $test $ui)) { return $ui }
    } while ((Get-Date) -lt $until)
}

$ui = WaitFor 8 { $true }
if (!$ui) { Refuse 'Could not verify the Claude Code chat and its composer.' }
DeferIfInUse
if (!(Blank $ui.box.Current.Value) -or $ui.ready) { Refuse 'Claude has a draft or attachment. Nothing sent.' }
$ui.box.SetValue($prompt)
$ui = WaitFor 3 { param($now) $now.text -ceq $prompt -and $now.ready }
DeferIfInUse
if (!$ui -or $ui.box.Current.Value -cne $prompt) { ClearOwn; Refuse 'Claude composer changed. Check the draft.' }
$ui.send.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
if (WaitFor 4 { param($now) Blank $now.text }) { exit 0 }
ClearOwn
Refuse 'Claude did not submit the connection check.'
