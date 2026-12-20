# Fixed, read-only MotionLab data bridge for local_usb.js. No device or
# command arguments. EOF on stdin is the only signal accepted from Node.
$ErrorActionPreference = 'Stop'
$cancel = [Console]::OpenStandardInput().ReadAsync([byte[]]::new(1), 0, 1)
$port = $null
$identified = $false
try {
    $ports = @(Get-PnpDevice -Class Ports -PresentOnly -ErrorAction SilentlyContinue |
        Where-Object { $_.Status -eq 'OK' -and $_.InstanceId -match '^USB\\VID_303A&PID_1001(?:&MI_00)?\\' } |
        ForEach-Object {
            $path = 'HKLM:\SYSTEM\CurrentControlSet\Enum\' + $_.InstanceId + '\Device Parameters'
            Get-ItemPropertyValue -LiteralPath $path -Name PortName
        })
    if ($cancel.IsCompleted) { return }
    if ($ports.Count -eq 0) { [Console]::WriteLine('FAIL absent'); return }
    if ($ports.Count -ne 1 -or $ports[0] -notmatch '^COM[1-9][0-9]*$') {
        [Console]::WriteLine('FAIL ambiguous')
        return
    }
    $port = [IO.Ports.SerialPort]::new($ports[0], 115200)
    $port.DtrEnable = $false
    $port.RtsEnable = $false
    $port.ReadTimeout = 150
    $port.WriteTimeout = 500
    $port.ReadBufferSize = 16384
    $port.Open()
    $port.DiscardInBuffer()
    $port.Write("`nINFO`n")
    $streaming = $false
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!$cancel.IsCompleted -and $port.IsOpen) {
        if ($timer.ElapsedMilliseconds -gt 5000) {
            [Console]::WriteLine('FAIL timeout')
            return
        }
        try { $line = $port.ReadLine().Trim() }
        catch [TimeoutException] { continue }
        if (!$identified) {
            if (!$line.StartsWith('INFO ')) { continue }
            if ($line -cnotmatch '^INFO MotionLab ([A-Za-z0-9._+-]{1,64}) (ready|missing|error) \d+ \d+ \S+ [01] \d+ V2(?: |$)') {
                [Console]::WriteLine('FAIL protocol')
                return
            }
            $info = 'INFO ' + $Matches[1] + ' ' + $Matches[2]
            $identified = $true
            $port.Write("STREAM 2`n")
            $timer.Restart()
        } elseif (!$streaming) {
            if ($line -ceq 'OK 2') {
                $streaming = $true
                $timer.Restart()
                [Console]::WriteLine($info)
            } elseif ($line.StartsWith('ERR ')) {
                [Console]::WriteLine('FAIL protocol')
                return
            }
        } elseif ($line -cmatch '^(?:S (?:ready|missing|error)|M2 [A-Za-z0-9+/]{64})$') {
            $timer.Restart()
            [Console]::WriteLine($line)
        } elseif ($line -cmatch '^M2(?: |$)') {
            # Report one invalid frame without exposing the damaged payload.
            [Console]::WriteLine('REJECT malformed')
        }
    }
} catch [UnauthorizedAccessException] {
    [Console]::WriteLine('FAIL busy')
} catch {
    [Console]::WriteLine('FAIL device')
} finally {
    if ($null -ne $port) {
        if ($identified -and $port.IsOpen) {
            try { $port.Write("STOP`n") } catch {}
        }
        $port.Dispose()
    }
}
