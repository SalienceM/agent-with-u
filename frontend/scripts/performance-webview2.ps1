param([Parameter(Mandatory=$true)][string]$SdkDir, [Parameter(Mandatory=$true)][string]$ProfileDir,
      [Parameter(Mandatory=$true)][string]$BuildDir)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$sdk = (Resolve-Path -LiteralPath $SdkDir).Path
$env:PATH = "$sdk;$env:PATH"
[void][Reflection.Assembly]::LoadFrom((Join-Path $sdk 'Microsoft.Web.WebView2.Core.dll'))
[void][Reflection.Assembly]::LoadFrom((Join-Path $sdk 'Microsoft.Web.WebView2.WinForms.dll'))
$env:WEBVIEW2_USER_DATA_FOLDER = $ProfileDir
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--disable-background-timer-throttling --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion'
$form = New-Object System.Windows.Forms.Form
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(-10000,-10000)
$form.ClientSize = New-Object System.Drawing.Size(1440,900)
$form.ShowInTaskbar = $false
$view = New-Object Microsoft.Web.WebView2.WinForms.WebView2
$view.Dock = 'Fill'
$props = New-Object Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties
$props.UserDataFolder = $ProfileDir
$view.CreationProperties = $props
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.add_Tick({
    if ($script:install.IsCompleted) {
        $timer.Stop()
        [void]$script:install.GetAwaiter().GetResult()
        $view.CoreWebView2.Navigate('https://awu-fixture.test/index.html')
    }
})
$view.add_CoreWebView2InitializationCompleted({
    param($sender, $eventArgs)
    if (-not $eventArgs.IsSuccess) {
        [Console]::Error.WriteLine($eventArgs.InitializationException.ToString())
        $form.Close()
    } else {
        $core = $sender.CoreWebView2
        $core.SetVirtualHostNameToFolderMapping('awu-fixture.test', $BuildDir, 'DenyCors')
        $core.add_WebMessageReceived({
            param($source,$message)
            if ($message.Source -eq 'https://awu-fixture.test/index.html') {
                [IO.File]::WriteAllText((Join-Path $ProfileDir 'result.json'), $message.WebMessageAsJson)
                $form.Close()
            }
        })
        $script:install = $core.AddScriptToExecuteOnDocumentCreatedAsync([IO.File]::ReadAllText((Join-Path $ProfileDir 'fixture.js')))
        $timer.Start()
    }
})
$form.Controls.Add($view)
$form.add_Shown({ [void]$view.EnsureCoreWebView2Async($null) })
try { [System.Windows.Forms.Application]::Run($form) }
finally { $timer.Dispose(); $view.Dispose(); $form.Dispose() }
