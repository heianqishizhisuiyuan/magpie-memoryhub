$ErrorActionPreference = 'Stop'
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$app = Get-Process -Name magpie -ErrorAction SilentlyContinue |
    Where-Object { $_.SessionId -eq $session -and $_.MainWindowHandle -ne 0 } |
    Select-Object -First 1
if (!$app) { exit 2 }

Add-Type -Name MagpieWindow -Namespace MemoryHub -MemberDefinition @"
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);

    // A background request can just flash the taskbar. Briefly join both UI queues for one retry.
    public static void Retry(IntPtr target, IntPtr original) {
        if (original == IntPtr.Zero || GetForegroundWindow() != original) return;
        uint active = GetWindowThreadProcessId(original, IntPtr.Zero);
        uint owner = GetWindowThreadProcessId(target, IntPtr.Zero);
        uint self = GetCurrentThreadId();
        if (active == 0 || owner == 0 || owner == active || !AttachThreadInput(self, active, true)) return;
        try {
            if (!AttachThreadInput(self, owner, true)) return;
            try {
                if (GetForegroundWindow() != original) return;
                BringWindowToTop(target);
                SetForegroundWindow(target);
            } finally { AttachThreadInput(self, owner, false); }
        } finally { AttachThreadInput(self, active, false); }
    }
"@

$window = $app.MainWindowHandle
$original = [MemoryHub.MagpieWindow]::GetForegroundWindow()
if ([MemoryHub.MagpieWindow]::IsIconic($window)) {
    [void][MemoryHub.MagpieWindow]::ShowWindowAsync($window, 9) # SW_RESTORE
    Start-Sleep -Milliseconds 100
}
if ([MemoryHub.MagpieWindow]::GetForegroundWindow() -eq $window) { exit 0 }
if ([MemoryHub.MagpieWindow]::GetForegroundWindow() -ne $original) { exit 3 }
[void][MemoryHub.MagpieWindow]::SetForegroundWindow($window)
Start-Sleep -Milliseconds 80
if ([MemoryHub.MagpieWindow]::GetForegroundWindow() -ne $window) {
    [MemoryHub.MagpieWindow]::Retry($window, $original)
    Start-Sleep -Milliseconds 80
}
if ([MemoryHub.MagpieWindow]::GetForegroundWindow() -ne $window) { exit 3 }
