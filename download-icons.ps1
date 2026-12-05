param(
  [string]$IconsDir = "$PSScriptRoot\icons"
)

# Domains to fetch and target filenames
$map = @{
  'github.com'    = 'github.png'
  'bilibili.com'  = 'bilibili.png'
  'www.bilibili.com' = 'bilibili.png'
  'bing.com'      = 'bing.png'
  'www.bing.com'  = 'bing.png'
  'deepseek.ai'   = 'deepseek.png'
}

# Create icons dir and backup existing files
if (-not (Test-Path $IconsDir)) { New-Item -ItemType Directory -Path $IconsDir -Force | Out-Null }
$backupDir = Join-Path $IconsDir 'backup'
if (-not (Test-Path $backupDir)) { New-Item -ItemType Directory -Path $backupDir -Force | Out-Null }

# Utility: save bytes to path
function Save-Bytes($bytes, $path) {
  [System.IO.File]::WriteAllBytes($path, $bytes)
}

# Utility: convert ICO bytes to PNG using System.Drawing
function Convert-IcoToPng($icoBytes, $outPngPath) {
  try {
    Add-Type -AssemblyName System.Drawing
    $ms = New-Object System.IO.MemoryStream(,(,$icoBytes))
    $bmp = [System.Drawing.Bitmap]::FromStream($ms)
    $bmp.Save($outPngPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $ms.Dispose()
    return $true
  } catch {
    Write-Verbose "ICO->PNG conversion failed: $_"
    return $false
  }
}

# Candidate paths to try for each domain (order matters)
function Get-Candidates($domain) {
  return @(
    "https://www.google.com/s2/favicons?domain=$domain&sz=128",
    "https://icons.duckduckgo.com/ip3/$domain.ico",
    "https://$domain/favicon-32x32.png",
    "https://$domain/favicon-16x16.png",
    "https://$domain/apple-touch-icon.png",
    "https://$domain/favicon.ico"
  )
}

# Main loop
foreach ($domain in $map.Keys) {
  $filename = $map[$domain]
  $outPath = Join-Path $IconsDir $filename
  # backup existing
  if (Test-Path $outPath) {
    $ts = (Get-Date).ToString('yyyyMMddHHmmss')
    Copy-Item $outPath (Join-Path $backupDir ("$($filename).$ts.bak")) -Force
  }

  Write-Output "Fetching icon for $domain -> $filename ..."
  $candidates = Get-Candidates $domain
  $succeeded = $false

  foreach ($url in $candidates) {
    try {
      Write-Output "  Trying $url ..."
      # Use Invoke-WebRequest to retrieve raw bytes
      $tmpBytes = $null
      $resp = Invoke-WebRequest -Uri $url -Method Get -UseBasicParsing -TimeoutSec 15 -ErrorAction Stop
      if ($resp -and $resp.RawContentLength -gt 0) {
        # Prefer response.RawContentStream if available
        if ($resp.RawContentStream) {
          $ms = New-Object System.IO.MemoryStream
          $resp.RawContentStream.CopyTo($ms)
          $tmpBytes = $ms.ToArray()
          $ms.Dispose()
        } elseif ($resp.Content) {
          $tmpBytes = [System.Text.Encoding]::UTF8.GetBytes($resp.Content)
        } else {
          $wc = New-Object System.Net.WebClient
          $tmpBytes = $wc.DownloadData($url)
        }
      } else {
        $wc = New-Object System.Net.WebClient
        $tmpBytes = $wc.DownloadData($url)
      }

      if (-not $tmpBytes -or $tmpBytes.Length -eq 0) {
        Write-Output "    No data returned from $url"
        continue
      }

      # Inspect header bytes to determine type
      if ($tmpBytes.Length -ge 4 -and $tmpBytes[0] -eq 0x00 -and $tmpBytes[1] -eq 0x00 -and $tmpBytes[2] -eq 0x01 -and $tmpBytes[3] -eq 0x00) {
        Write-Output "    Detected ICO format, converting to PNG..."
        if (Convert-IcoToPng $tmpBytes $outPath) {
          Write-Output "    Saved $outPath (converted from ICO)"
          $succeeded = $true
          break
        } else {
          Write-Output "    ICO conversion failed, will try next candidate"
          continue
        }
      }

      # PNG signature: 89 50 4E 47
      if ($tmpBytes.Length -ge 4 -and $tmpBytes[0] -eq 0x89 -and $tmpBytes[1] -eq 0x50 -and $tmpBytes[2] -eq 0x4E -and $tmpBytes[3] -eq 0x47) {
        Save-Bytes $tmpBytes $outPath
        Write-Output "    Saved PNG $outPath"
        $succeeded = $true
        break
      }
      # JPEG signature: FF D8 FF
      if ($tmpBytes.Length -ge 3 -and $tmpBytes[0] -eq 0xFF -and $tmpBytes[1] -eq 0xD8 -and $tmpBytes[2] -eq 0xFF) {
        try {
          Add-Type -AssemblyName System.Drawing
          $ms2 = New-Object System.IO.MemoryStream(,(,$tmpBytes))
          $bmp2 = [System.Drawing.Bitmap]::FromStream($ms2)
          $bmp2.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
          $bmp2.Dispose()
          $ms2.Dispose()
          Write-Output "    Saved JPG->PNG $outPath"
          $succeeded = $true
          break
        } catch {
          Write-Output "    JPEG->PNG conversion failed: $_"
        }
      }

      # Otherwise, save raw bytes as PNG filename and hope it works
      Save-Bytes $tmpBytes $outPath
      Write-Output "    Saved raw bytes to $outPath (may or may not be valid image)"
      $succeeded = $true
      break

    } catch {
      Write-Output "    Request failed: $_"
      continue
    }
  }

  if (-not $succeeded) {
  Write-Output "  All candidates failed for $domain, keeping existing or placeholder."
  }
}

Write-Output "Done. Replace icons in the extension folder with the downloaded files if successful."
Write-Output "After that, go to chrome://extensions and click 'Reload' for the extension to pick up new icons."