# dsh-window-pin helper
# Keeps a Win32 P/Invoke table warm and answers one-line commands from stdin.
#   commands : status | on | off | toggle | quit
#   replies  : one JSON object per line, ASCII only
#   mode     : persistent (default) or one-shot with -Once <command>
param(
    [switch]$Once,
    [string]$Command = 'status'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::ASCII

Add-Type -Namespace DshPin -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
public struct RECT { public int Left, Top, Right, Bottom; }
'@

$HWND_TOPMOST = [IntPtr](-1)
$HWND_NOTOPMOST = [IntPtr](-2)
$GWL_EXSTYLE = -20
$WS_EX_TOPMOST = 0x8
$SWP_FLAGS = 0x0001 -bor 0x0002 -bor 0x0010   # NOSIZE | NOMOVE | NOACTIVATE

$script:cached = [IntPtr]::Zero
$script:procIds = @{}

# Refresh the set of PIDs whose image is the DSH desktop shell.
function Get-ShellPids {
    $ids = @{}
    foreach ($p in (Get-Process -ErrorAction SilentlyContinue)) {
        try {
            if ($p.ProcessName -eq 'DeepSeek Harness' -or $p.ProcessName -like 'DeepSeek*Harness*') {
                $ids[[int]$p.Id] = $true
            } elseif ($p.Path -and ($p.Path -like '*DeepSeek Harness*.exe')) {
                $ids[[int]$p.Id] = $true
            }
        } catch { }
    }
    return $ids
}

# Largest visible top-level window owned by the shell process.
function Find-ShellWindow {
    if ($script:cached -ne [IntPtr]::Zero -and [DshPin.Win]::IsWindow($script:cached) -and [DshPin.Win]::IsWindowVisible($script:cached)) {
        return $script:cached
    }
    if ($script:procIds.Count -eq 0) { $script:procIds = Get-ShellPids }
    $script:best = [IntPtr]::Zero
    $script:bestArea = 0
    $callback = [DshPin.Win+EnumProc]{
        param($hWnd, $lParam)
        if (-not [DshPin.Win]::IsWindowVisible($hWnd)) { return $true }
        $owner = [uint32]0
        [void][DshPin.Win]::GetWindowThreadProcessId($hWnd, [ref]$owner)
        if (-not $script:procIds.ContainsKey([int]$owner)) { return $true }
        $rect = New-Object DshPin.Win+RECT
        if (-not [DshPin.Win]::GetWindowRect($hWnd, [ref]$rect)) { return $true }
        $area = ($rect.Right - $rect.Left) * ($rect.Bottom - $rect.Top)
        if ($area -gt $script:bestArea) { $script:bestArea = $area; $script:best = $hWnd }
        return $true
    }
    [void][DshPin.Win]::EnumWindows($callback, [IntPtr]::Zero)
    if ($script:best -ne [IntPtr]::Zero) { $script:cached = $script:best }
    return $script:best
}

function Test-Topmost($hWnd) {
    $ex = [DshPin.Win]::GetWindowLong($hWnd, $GWL_EXSTYLE)
    return (($ex -band $WS_EX_TOPMOST) -ne 0)
}

function Invoke-Command([string]$cmd) {
    $cmd = $cmd.Trim().ToLowerInvariant()
    if ($cmd -eq 'quit' -or $cmd -eq 'exit') { return @{ quit = $true } }

    $hwnd = Find-ShellWindow
    if ($hwnd -eq [IntPtr]::Zero) {
        return @{ ok = $false; error = 'window-not-found'; topmost = $false }
    }
    switch ($cmd) {
        'status' {
            return @{ ok = $true; topmost = (Test-Topmost $hwnd) }
        }
        'on' {
            [void][DshPin.Win]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, $SWP_FLAGS)
            return @{ ok = $true; topmost = (Test-Topmost $hwnd) }
        }
        'off' {
            [void][DshPin.Win]::SetWindowPos($hwnd, $HWND_NOTOPMOST, 0, 0, 0, 0, $SWP_FLAGS)
            return @{ ok = $true; topmost = (Test-Topmost $hwnd) }
        }
        'toggle' {
            $target = if (Test-Topmost $hwnd) { $HWND_NOTOPMOST } else { $HWND_TOPMOST }
            [void][DshPin.Win]::SetWindowPos($hwnd, $target, 0, 0, 0, 0, $SWP_FLAGS)
            return @{ ok = $true; topmost = (Test-Topmost $hwnd) }
        }
        default { return @{ ok = $false; error = 'unknown-command'; topmost = (Test-Topmost $hwnd) } }
    }
}

function Write-Reply($result) {
    $json = $result | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

if ($Once) {
    Write-Reply (Invoke-Command $Command)
    exit 0
}

# Ready banner so the parent knows the P/Invoke table compiled.
[Console]::Out.WriteLine('{"ok":true,"ready":true}')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Trim().Length -eq 0) { continue }
    try {
        $result = Invoke-Command $line
        if ($result.quit) { break }
        Write-Reply $result
    } catch {
        # The parent reads ASCII only; keep the reply encodable whatever the message holds.
        $reason = ($_.Exception.Message -replace '[^\x20-\x7E]', '?')
        if ($reason.Length -gt 240) { $reason = $reason.Substring(0, 240) }
        Write-Reply @{ ok = $false; error = $reason; topmost = $false }
    }
}
