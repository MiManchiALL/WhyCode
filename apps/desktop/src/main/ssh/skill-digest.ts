import type { Client } from 'ssh2'
import type { SkillTreeManifest } from './skill-files.ts'
import { execChannel, parseStdinSha256, quoteShell } from './provision.ts'

const COMPLETE = 'WHYCODE_SKILL_DIGEST_COMPLETE:'
const FAILED = '远端 Skill 内容校验失败，文件可能已变化；请检查读取权限和 sha256sum 后重试'

/** 目录与预算由 SFTP 校验；资源字节只在服务器流入 sha256sum，不下载或落临时文件。 */
function digestScript(manifest: SkillTreeManifest, index: number): string {
  const lines = ['{']
  for (const directory of manifest.directories) lines.push(`printf '%s\\000' 'd' ${quoteShell(directory)} || exit 1`)
  for (const file of manifest.files) {
    const path = quoteShell(file.absolute)
    lines.push(
      `[ -f ${path} ] && [ ! -L ${path} ] || exit 1`,
      `printf '%s\\000' 'f' ${quoteShell(file.path)} '${file.mode}' '${file.size}' || exit 1`,
      // 多读一字节使增长产生不同摘要，同时限制并发修改后的读取量。
      // 读失败由本包缺少完成标记报告，避免单个文件的诊断污染整批校验。
      `head -c ${file.size + 1} -- ${path} 2>/dev/null || exit 1`,
    )
  }
  // sha256sum 在管道前端读取失败时仍能输出摘要。只有读完本包，才在摘要行前输出带序号的完成标记。
  lines.push(`printf '${COMPLETE}${index}:' >&3`, '} | sha256sum || exit 1', '')
  return lines.join('\n')
}

export async function remoteSkillDigests(client: Client, manifests: SkillTreeManifest[]): Promise<(string | Error)[]> {
  const channel = await execChannel(client, '/bin/sh -s')
  return new Promise((resolve, reject) => {
    let output = ''
    let errorBytes = 0
    const fail = (message: string) => { clearTimeout(timer); reject(new Error(message)); channel.close() }
    const startTimer = () => setTimeout(() => fail('远端 Skill 内容校验超时，请重试'), 30_000)
    let timer = startTimer()
    channel.on('data', (chunk: Buffer) => {
      if (output.length + chunk.length > 256 * manifests.length) fail('远端 Skill 内容校验输出异常')
      else {
        output += chunk.toString('utf8')
        if (chunk.includes('\n') && output.split('\n').length <= manifests.length) {
          clearTimeout(timer)
          timer = startTimer()
        }
      }
    })
    channel.stderr.on('data', (chunk: Buffer) => {
      errorBytes += chunk.length
      if (errorBytes > 4096) fail('远端 Skill 内容校验失败，请检查文件读取权限和 sha256sum')
    })
    channel.once('error', (error: Error) => { clearTimeout(timer); reject(error) })
    channel.once('close', (code: number) => {
      clearTimeout(timer)
      const lines = output.replace(/\r?\n$/u, '').split(/\r?\n/u)
      if (code !== 0 || errorBytes || lines.length !== manifests.length) return reject(new Error(FAILED))
      resolve(lines.map((line, index) => {
        const prefix = `${COMPLETE}${index}:`
        const digest = line.startsWith(prefix) && parseStdinSha256(line.slice(prefix.length))
        return digest || new Error(FAILED)
      }))
    })
    channel.end('exec 3>&1\n' + manifests.map(digestScript).join(''))
  })
}
