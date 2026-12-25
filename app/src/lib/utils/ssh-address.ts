import type { HostProfile } from '#lib/types/hosts.js'

type Address = Partial<
  Pick<HostProfile, 'port' | 'ssh_config' | 'identity_file'>
> & { host: string }

const HOST = /^[a-z0-9][\w.:@-]{0,252}$/i
const UNSAFE = /[;$`|&<>\p{Cc}]/u
const WORD = /"([^"]*)"|'([^']*)'|(\S+)/g

/**
 * What a flag of `ssh` stands for. Any other belongs in the SSH config.
 */
const FLAGS: Record<
  string,
  (value: string, host: string) => Partial<Address>
> = {
  '-p': (value) => ({ port: readPort(value) }),
  '-i': (value) => ({ identity_file: value }),
  '-F': (value) => ({ ssh_config: value }),
  '-l': (user, host) =>
    host.includes('@') ? refuse() : { host: `${user}@${host}` },
}

function refuse(): never {
  throw new Error('invalid_ssh_command')
}

function readPort(text: string): number {
  const port = /^\d+$/.test(text) ? Number(text) : 0
  return port > 0 && port < 65_536 ? port : refuse()
}

function wordsOf(command: string): string[] {
  return Array.from(
    command.matchAll(WORD),
    ([, double, single, plain]) => double ?? single ?? plain ?? '',
  )
}

/**
 * Splits `-p22` as well as `-p 22` into a flag and its value.
 */
function apart(word: string): string[] {
  return /^-.{2}/.test(word) ? [word.slice(0, 2), word.slice(2)] : [word]
}

function readFlags(parts: string[], host: string): Partial<Address> {
  const found: Partial<Address> = {}
  while (parts.length > 0) {
    const [flag = '', value = refuse()] = parts.splice(0, 2)
    Object.assign(found, (FLAGS[flag] ?? refuse())(value, host))
  }
  return found
}

/**
 * An address as it is typed: an alias, `user@server`, or the whole `ssh`
 * command that works in a terminal.
 */
export function readAddress(text: string): Address {
  const [command, ...words] = wordsOf(text.trim())
  if (command !== 'ssh') return checked({ host: text.trim() })
  if (UNSAFE.test(text)) refuse()
  const parts = words.flatMap(apart)
  const host = parts.pop() ?? ''
  return checked({ host, ...readFlags(parts, host) })
}

function checked(address: Address): Address {
  return HOST.test(address.host) ? address : refuse()
}
