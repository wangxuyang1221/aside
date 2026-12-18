$ErrorActionPreference = "Stop"
$key = "Software\Google\Chrome\NativeMessagingHosts\dev.aside.bridge"
foreach ($scope in "CurrentUser", "LocalMachine") {
    foreach ($view in "Registry32", "Registry64") {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($scope, $view)
        try {
            $hostKey = $base.OpenSubKey($key)
            if ($null -ne $hostKey) {
                $hostKey.Dispose()
                throw "Unexpected host registration in $scope ($view)"
            }
        } finally {
            $base.Dispose()
        }
    }
}
