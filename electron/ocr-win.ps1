# Windows OCR for Joty screen clips and pasted images.
# Runs in Windows PowerShell 5.1 (WinRT projection); no modules or services.
# Prints {"text","language","lines"} as UTF-8 JSON; on failure writes the
# reason to stderr and exits 1.
param([Parameter(Mandatory = $true)][string]$ImagePath)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
$fs = $null
$stream = $null
$bitmap = $null
$converted = $null
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
    $script:asTask = $null
    foreach ($m in [System.WindowsRuntimeSystemExtensions].GetMethods()) {
        if ($m.Name -eq 'AsTask' -and $m.IsGenericMethodDefinition -and
            $m.GetGenericArguments().Count -eq 1 -and
            $m.GetParameters().Count -eq 1 -and
            $m.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1') {
            $script:asTask = $m
            break
        }
    }
    if ($null -eq $script:asTask) { throw 'WinRT AsTask bridge is unavailable.' }
    function Await-WinRT($Operation, [Type]$ResultType) {
        $task = $script:asTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
        if (-not $task.Wait(30000)) {
            try { $Operation.Cancel() } catch {}
            throw 'WinRT operation timed out.'
        }
        return ,($task.GetAwaiter().GetResult())
    }
    $fullPath = [System.IO.Path]::GetFullPath($ImagePath)
    # Bridge the local file directly. Allow cleanup while Windows is releasing
    # the stream after a timeout.
    $share = [System.IO.FileShare]::Read -bor [System.IO.FileShare]::Delete
    $fs = [System.IO.FileStream]::new($fullPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
    $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
    if ($decoder.PixelWidth -gt $max -or $decoder.PixelHeight -gt $max) {
        throw "Image exceeds OCR's maximum dimension ($max pixels); resize it first."
    }
    $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $converted = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert(
        $bitmap, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
        [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -eq $engine) { throw 'No supported OCR language is installed for this Windows user.' }
    $result = Await-WinRT ($engine.RecognizeAsync($converted)) ([Windows.Media.Ocr.OcrResult])
    $payload = [ordered]@{
        text = $result.Text
        language = $engine.RecognizerLanguage.LanguageTag
        lines = @($result.Lines | ForEach-Object { $_.Text })
    }
    [Console]::Out.Write(($payload | ConvertTo-Json -Compress -Depth 4))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    foreach ($d in @($converted, $bitmap, $stream, $fs)) {
        if ($null -ne $d) { try { $d.Dispose() } catch {} }
    }
}
