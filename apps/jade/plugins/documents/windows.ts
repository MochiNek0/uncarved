// 用本机的 Microsoft Office 或 WPS 把一份文件转成 PDF（或存成新格式），再把要看的页画成 PNG。只在 Windows 上：
// 前一半经 COM，后一半用系统自带的 Windows.Data.Pdf，都不用另外装东西。两半可以只做一半：LibreOffice 转出的 PDF 也由这里画。2026-12-30 用 WPS 12.1 试过；Microsoft Office 只试过转 PDF。
//
// 全部在一个 powershell.exe 里做，它也负责收尾：
// - COM 调用放在另一个线程，会卡在看不见的对话框上（密码、文件损坏），主线程到时间就放弃
// - WPS 在 Quit 之后不退出，留下几个进程；超时的时候 Office 也会留下。只结束这次多出来的、命令行是自动化启动的，
//   有文档窗口（能最大化）的不动：用户的文档可能被开在里面
// - jade 取消或自己没了，stdin 就关上，照样收尾
// 几个 jade 用一把锁排队：不然分不清进程是谁启动的。

import { spawn } from "node:child_process";

export type OfficeKind = "word" | "excel" | "powerpoint";

export interface RenderJob {
  kind: OfficeKind;
  /** 要转的文件（调用方复制出来的一份）；不给时 pdf 已经有了，只画。都是绝对路径 */
  file?: string;
  /** 转成的 PDF 放在哪 */
  pdf: string;
  /** 给了时存成新格式（docx、xlsx、pptx）放在这里，不转 PDF、不画 */
  saveAs?: string;
  /** 画的页放在哪；first 是 0 时不画 */
  out: string;
  first: number;
  last: number;
  /** 图片长边的像素 */
  side: number;
  timeoutMs: number;
}

/** pages 是 PDF 的总页数（没画时是 0）；files 按页的顺序，first 超出总页数时为空 */
export type Rendered = { engine: string; pages: number; files: string[] } | { error: "none" | "timeout" | "failed"; engine?: string; message?: string };
export type Render = (job: RenderJob, signal: AbortSignal) => Promise<Rendered>;

/** 在另一个线程里跑：找程序、转 PDF。进度写进 $s，主线程看得到 */
const WORKER = String.raw`
param($s, $job)
$ErrorActionPreference = 'Stop'
$none = [Type]::Missing
function Server($id) {
  $c = "Registry::HKEY_CLASSES_ROOT\$id\CLSID"
  if (-not (Test-Path $c)) { return '' }
  $clsid = (Get-Item $c).GetValue('')
  foreach ($k in "Registry::HKEY_CLASSES_ROOT\CLSID\$clsid\LocalServer32", "Registry::HKEY_CLASSES_ROOT\WOW6432Node\CLSID\$clsid\LocalServer32") {
    if (Test-Path $k) { return [string](Get-Item $k).GetValue('') }
  }
  return ''
}
$a = $null; $d = $null; $had = -1; $macros = $null
try {
  # WPS 会占用 Word.Application 这些名字，要看它指向哪个程序
  $ids = @{ word = @('Word.Application', 'winword.exe', 'KWPS.Application'); excel = @('Excel.Application', 'excel.exe', 'KET.Application'); powerpoint = @('PowerPoint.Application', 'powerpnt.exe', 'KWPP.Application') }[$job.kind]
  if ((Server $ids[0]) -match [regex]::Escape($ids[1])) { $id = $ids[0]; $s.engine = 'Microsoft Office' }
  elseif (Server $ids[2]) { $id = $ids[2]; $s.engine = 'WPS Office' }
  else { $s.error = 'none'; return }
  $a = New-Object -ComObject $id
  # 宏一律不运行。WPS 个人版没有宏，也可能没有这个属性
  try { $macros = $a.AutomationSecurity; $a.AutomationSecurity = 3 } catch { if ($s.engine -ne 'WPS Office') { throw } }
  # 密码随便给一个：没有密码的文件不看它，有密码的报错，不弹框
  if ($job.kind -eq 'word') {
    $had = $a.Documents.Count
    $a.DisplayAlerts = 0
    $d = $a.Documents.Open($job.file, $false, $true, $false, 'x', 'x', $false, 'x', 'x', 0, $none, $false)
    if ($job.saveAs) { $d.SaveAs2($job.saveAs, 12) } else { $d.ExportAsFixedFormat($job.pdf, 17) }
    $d.Close(0); $d = $null
    $left = $a.Documents.Count
  } elseif ($job.kind -eq 'excel') {
    $had = $a.Workbooks.Count
    $a.DisplayAlerts = $false
    $a.EnableEvents = $false
    $d = $a.Workbooks.Open($job.file, 0, $true, $none, 'x', 'x', $true)
    if ($job.saveAs) { $d.SaveAs($job.saveAs, 51) } else { $d.ExportAsFixedFormat(0, $job.pdf) }
    $d.Close($false); $d = $null
    $left = $a.Workbooks.Count
  } else {
    # PowerPoint 只有一个实例：用户开着时连到的就是用户的那个
    $had = $a.Presentations.Count
    if ($had -eq 0) { $a.DisplayAlerts = 1 }
    $d = $a.Presentations.Open($job.file, -1, 0, 0)
    if ($job.saveAs) { $d.SaveAs($job.saveAs, 24) } else { $d.SaveAs($job.pdf, 32) }
    $d.Close(); $d = $null
    $left = $a.Presentations.Count
  }
  if ($left -gt 0) { $s.keep = $true }
} catch {
  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  $s.error = 'failed'; $s.message = $e.Message
} finally {
  if ($a) {
    if ($d) { try { if ($job.kind -eq 'powerpoint') { $d.Close() } elseif ($job.kind -eq 'word') { $d.Close(0) } else { $d.Close($false) } } catch {} }
    # 可能是用户开着的 PowerPoint：还原，不影响它的加载项
    if ($null -ne $macros) { try { $a.AutomationSecurity = $macros } catch {} }
    if ($had -eq 0 -and -not $s.keep) { try { $a.Quit() } catch {} } elseif ($had -gt 0) { $s.keep = $true }
    [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($a)
  }
  $s.done = $true
}
`;

const MAIN = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$job = $env:JADE_OFFICE_JOB | ConvertFrom-Json
$worker = $env:JADE_OFFICE_WORKER
Remove-Item Env:JADE_OFFICE_JOB, Env:JADE_OFFICE_WORKER, Env:JADE_OFFICE_PS
$clock = [Diagnostics.Stopwatch]::StartNew()
$stdin = [Console]::OpenStandardInput().ReadAsync((New-Object byte[] 1), 0, 1)
function Over { $stdin.IsCompleted -or $clock.ElapsedMilliseconds -gt $job.timeoutMs }
function Reply($o) {
  $b = [Text.Encoding]::UTF8.GetBytes(($o | ConvertTo-Json -Compress))
  $out = [Console]::OpenStandardOutput(); $out.Write($b, 0, $b.Length); $out.Flush()
}
function Automated {
  Get-CimInstance Win32_Process -Filter "Name='wps.exe' OR Name='et.exe' OR Name='wpp.exe' OR Name='winword.exe' OR Name='excel.exe' OR Name='powerpnt.exe'" |
    Where-Object { $_.CommandLine -match '/automation\b.*-embedding' }
}
# 有能最大化的窗口：是文档窗口，不是对话框
function HasDocument($id) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $p -or $p.MainWindowHandle -eq 0) { return $false }
  if (-not ('JadeOffice.Win' -as [type])) { Add-Type -Namespace JadeOffice -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);' }
  return ([JadeOffice.Win]::GetWindowLong($p.MainWindowHandle, -16) -band 0x10000) -ne 0
}

$s = [hashtable]::Synchronized(@{ engine = $null; error = $null; message = $null; keep = $false; done = $false })
if ($job.file) {
$lock = New-Object Threading.Mutex($false, 'Local\jade-office')
$mine = $false
try {
  while (-not $mine) {
    if (Over) { Reply @{ error = 'timeout' }; exit }
    try { $mine = $lock.WaitOne(100) } catch { if ($_.Exception.InnerException -is [Threading.AbandonedMutexException]) { $mine = $true } else { throw } }
  }
  $before = @(Automated | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.Ticks)" })
  $space = [runspacefactory]::CreateRunspace(); $space.ApartmentState = 'STA'; $space.Open()
  $ps = [powershell]::Create(); $ps.Runspace = $space
  [void]$ps.AddScript($worker).AddArgument($s).AddArgument($job)
  [void]$ps.BeginInvoke()
  while (-not $s.done -and -not (Over)) { Start-Sleep -Milliseconds 20 }
  $finished = $s.done
  if (-not ($finished -and ($s.keep -or $s.error -eq 'none'))) {
    # Office 自己会退出，等它一下；WPS 不会
    $until = $clock.ElapsedMilliseconds + $(if ($finished -and $s.engine -ne 'WPS Office') { 3000 } else { 0 })
    do {
      $new = @(Automated | Where-Object { $before -notcontains "$($_.ProcessId) $($_.CreationDate.Ticks)" })
      if ($new.Count -eq 0 -or $clock.ElapsedMilliseconds -ge $until) { break }
      Start-Sleep -Milliseconds 200
    } while ($true)
    foreach ($p in $new) { if (-not (HasDocument $p.ProcessId)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } }
  }
} finally {
  if ($mine) { $lock.ReleaseMutex() }
}
if (-not $finished) { Reply @{ error = 'timeout'; engine = $s.engine }; [Environment]::Exit(0) }
if ($s.error) { Reply @{ error = $s.error; engine = $s.engine; message = $s.message }; [Environment]::Exit(0) }
}
if ($job.first -lt 1 -or $job.saveAs) { Reply @{ engine = $s.engine; pages = 0; files = @() }; [Environment]::Exit(0) }

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $as = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
  $asOp = @($as | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation${"`"}1' })[0]
  $asDo = @($as | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
  function Await($op, $type) { $t = $asOp.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(); $t.Result }
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($job.pdf)) ([Windows.Storage.StorageFile])
  $doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  $count = [int]$doc.PageCount
  $files = @()
  for ($n = $job.first; $n -le [Math]::Min($job.last, $count); $n++) {
    $page = $doc.GetPage([uint32]($n - 1))
    $scale = $job.side / [Math]::Max($page.Size.Width, $page.Size.Height)
    $o = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $o.DestinationWidth = [uint32][Math]::Max(1, [Math]::Round($page.Size.Width * $scale))
    $o.DestinationHeight = [uint32][Math]::Max(1, [Math]::Round($page.Size.Height * $scale))
    $mem = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $asDo.Invoke($null, @($page.RenderToStreamAsync($mem, $o))).Wait()
    $from = [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($mem.GetInputStreamAt(0))
    $name = Join-Path $job.out "page-$n.png"
    $to = [IO.File]::Create($name); $from.CopyTo($to); $to.Close()
    $page.Dispose()
    $files += $name
  }
  Reply @{ engine = $s.engine; pages = $count; files = @($files) }
} catch {
  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  Reply @{ error = 'failed'; engine = $s.engine; message = "the pages could not be drawn: $($e.Message)" }
}
[Environment]::Exit(0)
`;

/** 脚本自己到时间会收尾；再过这么久还没结束才强行结束它 */
const GRACE_MS = 15_000;

export const renderOnWindows: Render = (job, signal) =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // 脚本经环境变量传：长命令行容易被杀毒软件当成可疑的（同 jade/computer）
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "Invoke-Expression $env:JADE_OFFICE_PS"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, JADE_OFFICE_PS: MAIN, JADE_OFFICE_WORKER: WORKER, JADE_OFFICE_JOB: JSON.stringify(job) },
    });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-2000)));
    child.stdin.on("error", () => {});
    let hard = setTimeout(() => child.kill(), job.timeoutMs + GRACE_MS);
    const stop = () => {
      child.stdin.end();
      clearTimeout(hard);
      hard = setTimeout(() => child.kill(), GRACE_MS);
    };
    signal.addEventListener("abort", stop, { once: true });
    const settle = () => {
      clearTimeout(hard);
      signal.removeEventListener("abort", stop);
    };
    child.once("error", (e) => {
      settle();
      reject(e);
    });
    child.once("close", () => {
      settle();
      if (signal.aborted) return reject(signal.reason);
      try {
        resolve(JSON.parse(Buffer.concat(out).toString("utf8")) as Rendered);
      } catch {
        resolve({ error: "failed", message: err.trim() || "PowerShell ended without a result" });
      }
    });
  });
