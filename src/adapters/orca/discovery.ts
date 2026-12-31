import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { MenagerieError } from '../../core/model.ts'
import type { RunOptions } from '../../core/ports.ts'

export type Runner = (file: string, args: string[], options: RunOptions & { timeoutMs: number }) => Promise<string>

export function failed() {
  // Even a short stderr or spawn error can contain an entire memory fact or tool credential.
  return new MenagerieError('orca_cli_failed', 'Orca CLI failed or returned an unexpected response.')
}

function rejection(raw: string) {
  let response
  try { response = JSON.parse(raw) } catch { return failed() }
  if (response?.ok !== false || typeof response.error?.message !== 'string') return failed()
  const { code, message } = response.error
  if (code === 'runtime_error' && (/Can[’']t reach this app/.test(message) || message.includes('toolAddress'))) {
    return new MenagerieError('orca_cli_failed',
      'Orca could not reach that MCP tool address. Check that the server is running and the URL is right, then try again.')
  }
  if (code === 'invalid_argument' && message.includes('Only your owner and teammates') && message.includes('Use worker agents')) {
    return new MenagerieError('orca_cli_failed',
      'Orca only allows changing "Use worker agents" and "Track tasks and questions" directly in Bot Settings.')
  }
  return failed()
}

function command(file: string, args: string[]) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args }
  // cmd reparses batch arguments. Refuse expansion, redirection and command separators.
  const words = [file, ...args]
  if (words.some(word => /["%!&|<>^\r\n]/.test(word))) throw failed()
  return {
    file: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', '"' + words.map(word => '"' + word + '"').join(' ') + '"']
  }
}

export function alreadyForgotten(raw: string) {
  try {
    const response = JSON.parse(raw)
    return response?.ok === false && response.error?.code === 'invalid_argument' &&
      typeof response.error.message === 'string' &&
      response.error.message.startsWith('No line in MEMORY.md states that fact.')
  } catch { return false }
}

export const runCli: Runner = async (file, args, { signal, timeoutMs, onSpawn }) => {
  const cmd = command(file, args)
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new MenagerieError('cancelled', 'Orca command cancelled.'))
    if (signal?.aborted) return cancel()
    const child = execFile(cmd.file, cmd.args, {
      shell: false, windowsHide: true, windowsVerbatimArguments: cmd.file !== file,
      maxBuffer: 16 * 1024 * 1024, encoding: 'utf8'
    }, (error, stdout) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (error && typeof error.code === 'number' && args.slice(0, 3).join(' ') === 'bot memory forget' &&
          alreadyForgotten(stdout)) {
        resolve('{"ok":true,"result":{}}')
      } else if (error) reject(typeof error.code === 'number' ? rejection(stdout) : failed())
      else resolve(stdout)
    })
    const abort = () => {
      child.kill('SIGKILL')
      cancel()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new MenagerieError('timeout', 'Orca command timed out.', true))
    }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    child.stdin?.end()
    try {
      if (child.pid) onSpawn?.(child.pid)
    } catch {
      child.kill('SIGKILL')
      reject(failed())
    }
  })
}

export function candidates(setting: string | null, env = process.env, platform = process.platform, home = homedir()) {
  const { isAbsolute, join, normalize } = platform === 'win32' ? win32 : posix
  const paths = [setting, env.ORCA_CLI_COMMAND]
  if (platform === 'linux') {
    const dir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca/linux-orca-cli-shim')
    paths.push(join(dir, 'orca-ide'), join(dir, 'orca'), '/usr/local/bin/orca-ide')
  } else if (platform === 'darwin') {
    paths.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca',
      join(home, 'Library/Application Support/orca/bin/orca'),
      ...['/Applications', join(home, 'Applications')].map(dir => join(dir, 'Orca.app/Contents/Resources/bin/orca')))
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(home, 'AppData/Local')
    const roaming = env.APPDATA || join(home, 'AppData/Roaming')
    for (const root of [join(local, 'Programs/Orca'), join(roaming, 'orca')]) {
      if (root) paths.push(join(root, 'resources/bin/orca.cmd'), join(root, 'resources/bin/orca.exe'), join(root, 'bin/orca.cmd'), join(root, 'bin/orca.exe'))
    }
  }
  return [...new Set(paths.flatMap(path => path ? [normalize(path.replace(/^~(?=[/\\])/, () => home))] : []))]
    .filter(path => isAbsolute(path) && !(platform === 'linux' && /^\/(usr\/)?bin\/orca$/.test(path)))
}

export function result(raw: string): Record<string, unknown> {
  let value
  try { value = JSON.parse(raw) } catch { throw failed() }
  if (value?.ok !== true) throw rejection(raw)
  return object(value.result)
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failed()
  return value as Record<string, unknown>
}

// Resolve through links and compare file identity too, so an alias or hard link cannot
// accidentally launch the screen reader during the version probe.
async function screenReader(file: string) {
  const candidate = await stat(file)
  for (const path of ['/usr/bin/orca', '/bin/orca']) {
    try {
      const other = await stat(path)
      if (candidate.dev === other.dev && candidate.ino === other.ino) return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return false
}

export async function discover(setting: string | null, run: Runner, options: Parameters<Runner>[2]) {
  let timeout: MenagerieError | null = null
  for (const file of candidates(setting)) {
    try {
      if (process.platform === 'linux' && await screenReader(file)) continue
      const version = (await run(file, ['--version'], options)).trim()
      if (!/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(version)) continue
      const status = result(await run(file, ['status', '--environment', 'local', '--json'], options))
      if (typeof object(status.app).running === 'boolean' && object(status.target).kind === 'local') {
        return { file, version }
      }
    } catch (error) {
      if (error instanceof MenagerieError && error.code === 'cancelled') throw error
      if (error instanceof MenagerieError && error.code === 'timeout') timeout = error
    }
  }
  if (timeout) throw timeout
  throw new MenagerieError('orca_cli_missing', 'Could not verify a local Orca CLI. Check the Orca CLI path.')
}
