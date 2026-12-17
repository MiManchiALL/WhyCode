export function powerShellCommandArgs(command: string, stdin: 'ignore' | 'pipe' = 'pipe', shell = 'powershell.exe'): string[] {
  // scriptblock 调用会重置 $?；在正文结束时保存状态，供外层完成输出后退出。
  const script = [
    command,
    '$script:__whycodeCommandSucceeded = $?',
    '$script:__whycodeCommandExitCode = $LASTEXITCODE',
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  // -EncodedCommand 会把 stderr 序列化为 CLIXML。只传固定引导程序和 Base64 数据，
  // 先设置 UTF-8 再解析用户脚本，让语法错误也使用相同编码，且不经过原生命令行引号重解释。
  const bootstrap = [
    '[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    // wsl.exe 的宿主诊断默认可能是 UTF-16LE，保留用户显式配置。
    "if ($null -eq $env:WSL_UTF8) { $env:WSL_UTF8 = '1' }",
    `try { $__whycodeScript = [scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}'))) }`,
    'catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
    // return 可在状态赋值前正常结束正文；throw 和显式 exit 仍由 PowerShell 处理。
    '$__whycodeCommandSucceeded = $true',
    // 必须等 Out-Default 完成对象格式化；正文内 exit 会丢弃尚未写出的表格。
    '& $__whycodeScript | Out-Default',
    'if ($__whycodeCommandSucceeded) { exit 0 }',
    'if (($null -ne $__whycodeCommandExitCode) -and ($__whycodeCommandExitCode -ne 0)) { exit $__whycodeCommandExitCode }',
    'exit 1',
  ].join('\n')
  const args = ['-NoLogo', '-NoProfile', '-OutputFormat', 'Text', '-Command', bootstrap]
  if (stdin === 'ignore') args.unshift('-NonInteractive')
  // 在创建本机管道或发送 SSH 请求前检查 CreateProcessW 上限。固定参数和 Base64 不含双引号，
  // 计入空白参数的外层引号、分隔空格和末尾 NUL。
  const length = [shell, ...args].reduce((n, arg) => n + arg.length + 1 + (/\s/.test(arg) ? 2 : 0), 0)
  if (length > 32_767) throw new Error('超过 Windows 命令行长度限制，请将脚本保存到文件后运行')
  return args
}
