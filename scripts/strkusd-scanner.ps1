[CmdletBinding()]
param(
  [string]$Symbol = "STRKUSD",
  [string]$ApiBase = "https://api.india.delta.exchange",
  [int]$MaxTickerAgeSeconds = 60
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Num([object]$Value) {
  $n = 0.0
  if (-not [double]::TryParse([string]$Value, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) {
    throw "Invalid numeric market-data value."
  }
  return $n
}

function Get-ClosedCandles([string]$Resolution, [int]$Seconds) {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $start = $now - (220 * $Seconds)
  $url = "$ApiBase/v2/history/candles?resolution=$Resolution&symbol=$Symbol&start=$start&end=$now"
  $response = Invoke-RestMethod -Uri $url -Method Get -TimeoutSec 20
  if (-not $response.success) { throw "Candle request failed: $Resolution" }

  $rows = @($response.result)
  $items = @(
    foreach ($row in $rows) {
      $time = [long](Num $row.time)
      if (($time + $Seconds) -le $now) {
        [PSCustomObject]@{
          Time = $time
          Open = (Num $row.open)
          High = (Num $row.high)
          Low = (Num $row.low)
          Close = (Num $row.close)
          Volume = (Num $row.volume)
        }
      }
    }
  ) | Sort-Object Time

  if ($items.Count -lt 60) { throw "Insufficient completed candles for $Resolution." }
  return ,$items
}

function Ema([double[]]$Values, [int]$Period) {
  $sum = 0.0
  for ($i = 0; $i -lt $Period; $i++) { $sum += $Values[$i] }
  $value = $sum / $Period
  $k = 2.0 / ($Period + 1.0)
  for ($i = $Period; $i -lt $Values.Count; $i++) { $value = (($Values[$i] - $value) * $k) + $value }
  return $value
}

function Rsi([double[]]$Values, [int]$Period = 14) {
  $gain = 0.0
  $loss = 0.0
  for ($i = 1; $i -le $Period; $i++) {
    $d = $Values[$i] - $Values[$i - 1]
    if ($d -gt 0) { $gain += $d } elseif ($d -lt 0) { $loss += [Math]::Abs($d) }
  }
  $ag = $gain / $Period
  $al = $loss / $Period
  for ($i = $Period + 1; $i -lt $Values.Count; $i++) {
    $d = $Values[$i] - $Values[$i - 1]
    $g = if ($d -gt 0) { $d } else { 0.0 }
    $l = if ($d -lt 0) { [Math]::Abs($d) } else { 0.0 }
    $ag = (($ag * ($Period - 1)) + $g) / $Period
    $al = (($al * ($Period - 1)) + $l) / $Period
  }
  if ($al -eq 0) { if ($ag -eq 0) { return 50.0 }; return 100.0 }
  return 100.0 - (100.0 / (1.0 + ($ag / $al)))
}

function Analyse([string]$Name, [object[]]$Candles) {
  $closes = [double[]]@($Candles | ForEach-Object { [double]$_.Close })
  $volumes = [double[]]@($Candles | ForEach-Object { [double]$_.Volume })
  $last = $Candles[$Candles.Count - 1]
  $prev = $Candles[$Candles.Count - 2]
  $prior = @($volumes | Select-Object -Skip ($volumes.Count - 21) -First 20)
  $avgVol = ($prior | Measure-Object -Average).Average
  $volRatio = if ($avgVol -gt 0) { $last.Volume / $avgVol } else { 0.0 }
  $e20 = Ema $closes 20
  $e50 = Ema $closes 50
  $rsi = Rsi $closes 14
  $bias = "NEUTRAL"
  if ($last.Close -lt $e20 -and $e20 -lt $e50) { $bias = "BEARISH" }
  elseif ($last.Close -gt $e20 -and $e20 -gt $e50) { $bias = "BULLISH" }
  return [PSCustomObject]@{
    Timeframe = $Name
    CandleUTC = [DateTimeOffset]::FromUnixTimeSeconds([long]$last.Time).UtcDateTime.ToString("yyyy-MM-dd HH:mm")
    Close = $last.Close
    EMA20 = $e20
    EMA50 = $e50
    RSI14 = $rsi
    Bias = $bias
    Volume = $last.Volume
    VolumeRatio = $volRatio
    PreviousHigh = $prev.High
    PreviousLow = $prev.Low
  }
}

try {
  $Symbol = $Symbol.Trim().ToUpperInvariant()
  $tickerResponse = Invoke-RestMethod -Uri "$ApiBase/v2/tickers/$Symbol" -Method Get -TimeoutSec 20
  if (-not $tickerResponse.success) { throw "Ticker request failed." }
  $t = $tickerResponse.result

  # Numeric ticker timestamp is microseconds in observed Delta responses.
  $rawTs = Num $t.timestamp
  if ($rawTs -gt 100000000000000) { $tickerTs = [long][Math]::Floor($rawTs / 1000000.0) }
  elseif ($rawTs -gt 100000000000) { $tickerTs = [long][Math]::Floor($rawTs / 1000.0) }
  else { $tickerTs = [long]$rawTs }

  $age = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $tickerTs
  if ($age -lt -5 -or $age -gt $MaxTickerAgeSeconds) { throw "Ticker stale or timestamp invalid. Age seconds: $age" }

  $ltp = Num $t.close
  $mark = Num $t.mark_price
  $bid = Num $t.quotes.best_bid
  $ask = Num $t.quotes.best_ask
  if ($ltp -le 0 -or $mark -le 0 -or $bid -le 0 -or $ask -lt $bid) { throw "Invalid ticker price or order book." }

  Write-Host ""
  Write-Host "Fetching completed 15m / 1h / 4h candles..." -ForegroundColor Cyan
  $a15 = Analyse "15m" (Get-ClosedCandles "15m" 900)
  $a1h = Analyse "1h" (Get-ClosedCandles "1h" 3600)
  $a4h = Analyse "4h" (Get-ClosedCandles "4h" 14400)

  $breakDown = $a15.Close -lt $a15.PreviousLow
  $breakUp = $a15.Close -gt $a15.PreviousHigh
  $volumeOK = $a15.VolumeRatio -ge 1.2
  $signal = "WAIT"
  $reason = "No confirmed multi-timeframe trigger."
  if ($a4h.Bias -eq "BEARISH" -and $a1h.Bias -eq "BEARISH" -and $a15.Bias -eq "BEARISH" -and $breakDown -and $volumeOK -and $a15.RSI14 -ge 30 -and $a15.RSI14 -le 60) {
    $signal = "SHORT WATCH"
    $reason = "All timeframes bearish; completed 15m close broke prior low with 1.2x relative volume."
  }
  elseif ($a4h.Bias -eq "BULLISH" -and $a1h.Bias -eq "BULLISH" -and $a15.Bias -eq "BULLISH" -and $breakUp -and $volumeOK -and $a15.RSI14 -ge 40 -and $a15.RSI14 -le 70) {
    $signal = "LONG WATCH"
    $reason = "All timeframes bullish; completed 15m close broke prior high with 1.2x relative volume."
  }

  Write-Host ""
  Write-Host "=== $Symbol TICKER ===" -ForegroundColor Cyan
  [PSCustomObject]@{
    LTP = $ltp
    Mark = $mark
    Bid = $bid
    Ask = $ask
    SpreadBps = [Math]::Round((($ask - $bid) / (($ask + $bid) / 2.0)) * 10000.0, 2)
    Funding = (Num $t.funding_rate)
    OIContracts = (Num $t.oi_contracts)
    OIValueUSD = (Num $t.oi_value_usd)
    OIChange6hUSD = (Num $t.oi_change_usd_6h)
    TickerAgeSeconds = $age
  } | Format-List

  Write-Host ""
  Write-Host "=== CLOSED-CANDLE INDICATORS ===" -ForegroundColor Cyan
  @($a15, $a1h, $a4h) | Format-Table Timeframe, CandleUTC, Close, EMA20, EMA50, RSI14, Bias, Volume, VolumeRatio -AutoSize
  Write-Host ""
  Write-Host "SIGNAL: $signal" -ForegroundColor Yellow
  Write-Host $reason
  Write-Host "15m prior-low break: $breakDown | prior-high break: $breakUp | volume confirmation: $volumeOK"
  Write-Host "READ ONLY: no entry, stop, target, position size, or exchange order is generated."
}
catch {
  Write-Error $_
  Write-Host "RESULT: WAIT — data validation failed. No order was sent." -ForegroundColor Yellow
  exit 1
}
