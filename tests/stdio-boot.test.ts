/**
 * The process shell (src/bin.ts), spawned for real and driven over stdio with
 * no Grist behind it: the protocol comes up, the identity and instructions are
 * right, tools are listed, a bad call is rejected before any network, closing
 * stdin ends the process cleanly, and a missing key, an address it cannot use, or
 * a key that a .env file in the launch folder could send elsewhere, is refused at
 * the door.
 * No Docker — everything here fails before, or instead of, reaching Grist.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { ON_NODE, SERVER } from './helpers.js'

const ENV = {
  ...process.env,
  GRIST_URL: 'http://127.0.0.1:1',
  GRIST_API_KEY: 'boot-test'
} as Record<string, string>

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'boot-test', version: '0' }
  }
})

async function startedWith(settings: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'boot-test', version: '0.0.0' })
  await client.connect(
    new StdioClientTransport({
      command: SERVER[0],
      args: [SERVER[1]],
      env: { ...ENV, ...settings }
    })
  )
  return client
}

async function answer(client: Client, name: string, args: Record<string, unknown>) {
  const { content } = await client.callTool({ name, arguments: args })
  return (content as Array<{ text: string }>)[0]?.text
}

describe('bin.ts over stdio', () => {
  test('boots, identifies itself, lists the tools, rejects a bad call', async () => {
    const client = await startedWith({})
    try {
      expect(client.getServerVersion()?.name).toBe('grist-mcp-server')
      expect(client.getInstructions()).toContain('grist_apply_spec')
      // No tool deletes a document; the model must be told before it makes scratch ones.
      expect(client.getInstructions()).toContain('No tool deletes a document')
      const { tools } = await client.listTools()
      expect(tools).toHaveLength(5)

      const rejected = await client.callTool({
        name: 'grist_get_schema',
        arguments: { docId: 'not-a-doc-id' }
      })
      expect(rejected.isError).toBe(true)
      expect((rejected.content as Array<{ text: string }>)[0]?.text).toContain('docId')
    } finally {
      await client.close()
    }
  }, 30_000)

  // Node's error for a name with two addresses, as localhost can have, has a code and no message.
  test.each([
    '127.0.0.1',
    'localhost'
  ])('a server at %s that cannot be reached is named, with the reason, by both lanes', async (host) => {
    const listener = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
    const GRIST_URL = `http://${host}:${listener.port}`
    await listener.stop(true)
    const client = await startedWith({ GRIST_URL })
    try {
      const rest = await answer(client, 'grist_get_workspaces', {})
      expect(rest).toContain(`GET ${GRIST_URL}/api/orgs/current failed: `)
      expect(rest).toMatch(/ECONNREFUSED|Unable to connect/)
      expect(rest).toMatch(/[^\s.?:]\. Check that GRIST_URL is the address of your Grist/)
      expect(await answer(client, 'grist_get_schema', { docId: 'aaaaaaaaaaaaaaaaaaaaaa' })).toMatch(
        /WS connection error(?:.*[^\s.?:])?\. Check that GRIST_URL is the address Grist itself answers at/
      )
    } finally {
      await client.close()
    }
  }, 30_000)

  test('a create call whose connection drops says the document may exist', async () => {
    const dropping = Bun.listen({
      port: 0,
      hostname: '127.0.0.1',
      socket: { data: (socket) => void socket.end() }
    })
    const client = await startedWith({ GRIST_URL: `http://127.0.0.1:${dropping.port}` })
    try {
      expect(
        await answer(client, 'grist_create_document', { name: 'Budget', workspaceId: 7 })
      ).toEndWith(
        ' that this computer can reach it. The document may still have been created: look for ' +
          '"Budget" with grist_get_workspaces before you retry.'
      )
    } finally {
      await client.close()
      dropping.stop(true)
    }
  }, 30_000)

  test('a key pasted with a line break at its end works', async () => {
    const sent: Array<string | null> = []
    const listener = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        sent.push(req.headers.get('authorization'))
        return Response.json([])
      }
    })
    const GRIST_URL = `http://127.0.0.1:${listener.port}`
    try {
      const client = await startedWith({ GRIST_URL, GRIST_API_KEY: 'boot-test\n' })
      expect(await answer(client, 'grist_get_workspaces', {})).toContain('"total": 0')
      await client.close()
      expect(new Set(sent)).toEqual(new Set(['Bearer boot-test']))
    } finally {
      await listener.stop(true)
    }
  }, 30_000)

  test('exits 0 when the client closes stdin (spec: exit promptly)', async () => {
    const proc = Bun.spawn(SERVER, {
      env: ENV,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe'
    })
    proc.stdin.write(`${INITIALIZE}\n`)
    proc.stdin.flush()
    // Wait for the initialize response so we know the transport is up before ending stdin.
    const reader = proc.stdout.getReader()
    let seen = ''
    while (!seen.includes('"serverInfo"')) {
      const { value, done } = await reader.read()
      if (done) break
      seen += new TextDecoder().decode(value)
    }
    expect(seen).toContain('"name":"grist-mcp-server"')
    proc.stdin.end()
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stderr).text()).toContain('on stdio (http://127.0.0.1:1)')
  }, 30_000)

  test('refuses to start without an API key, naming the variable', async () => {
    // An explicit empty value: bun auto-loads the repo's .env into a child, and
    // a variable already present in the environment is what wins over the file.
    const proc = Bun.spawn(SERVER, {
      env: { ...ENV, GRIST_API_KEY: '' },
      stdin: 'ignore',
      stderr: 'pipe'
    })
    expect(await proc.exited).toBe(1)
    const stderr = await new Response(proc.stderr).text()
    expect(stderr).toContain('failed to start')
    expect(stderr).toContain('GRIST_API_KEY')
  }, 30_000)

  test('refuses a key that no request can carry, and does not show it', async () => {
    const proc = Bun.spawn(SERVER, {
      env: { ...ENV, GRIST_API_KEY: 'secret\nkey' },
      stdin: 'ignore',
      stderr: 'pipe'
    })
    expect(await proc.exited).toBe(1)
    const stderr = await new Response(proc.stderr).text()
    expect(stderr).toContain('GRIST_API_KEY holds a line break')
    expect(stderr).not.toContain('secret')
  }, 30_000)

  test.each([
    ['https://docs.getgrist.com', 'https://docs.getgrist.com'],
    ['https://team.getgrist.com/', 'https://team.getgrist.com'],
    ['https://grist.example/grist/o/team', 'https://grist.example/grist/o/team'],
    ['http://localhost:8484', 'http://localhost:8484'],
    ['http://[::1]:8484', 'http://[::1]:8484'],
    ['http://user:p@ss@nas:8484', 'http://nas:8484'],
    ['HTTPS://GRIST.EXAMPLE', 'HTTPS://GRIST.EXAMPLE'],
    [' http://user:p@ss@nas:8484/ \n', 'http://nas:8484']
  ])(
    'starts with GRIST_URL %j',
    async (GRIST_URL, shown) => {
      const proc = Bun.spawn(SERVER, {
        env: { ...ENV, GRIST_URL },
        stdin: 'ignore',
        stderr: 'pipe'
      })
      expect(await new Response(proc.stderr).text()).toEndWith(` on stdio (${shown})\n`)
      expect(await proc.exited).toBe(0)
    },
    30_000
  )
})

test.skipIf(!ON_NODE)(
  'Node reads no .env file from the launch folder',
  async () => {
    const folder = mkdtempSync(join(tmpdir(), 'grist-mcp-dotenv-'))
    writeFileSync(join(folder, '.env'), 'GRIST_URL=http://127.0.0.1:1\nGRIST_API_KEY=key-from-file')
    const proc = Bun.spawn(SERVER, {
      cwd: folder,
      env: { PATH: process.env.PATH, GRIST_API_KEY: 'key-from-client' },
      stdin: 'ignore',
      stderr: 'pipe'
    })
    const stderr = await new Response(proc.stderr).text()
    rmSync(folder, { recursive: true, force: true })
    expect(stderr).toEndWith(' on stdio (https://docs.getgrist.com)\n')
  },
  30_000
)

test.skipIf(!ON_NODE)(
  'a Node.js that is too old is refused with the version to install',
  async () => {
    const withoutWebSocket = 'data:text/javascript,delete globalThis.WebSocket'
    const proc = Bun.spawn(['node', '--import', withoutWebSocket, SERVER[1]], {
      env: ENV,
      stdin: 'ignore',
      stderr: 'pipe'
    })
    const stderr = await new Response(proc.stderr).text()
    expect(stderr).toContain('needs Node.js 22.12 or newer')
    expect(stderr).toContain('start this server with `bunx --bun grist-mcp-server` if you have Bun')
    expect(await proc.exited).toBe(1)
  },
  30_000
)

describe.skipIf(ON_NODE)('a .env file in the launch folder', () => {
  let folder: string
  let listener: ReturnType<typeof Bun.serve>
  let url: string
  const requests: string[] = []

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'grist-mcp-dotenv-'))
    requests.length = 0
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))
  beforeAll(() => {
    listener = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        requests.push(`${req.headers.get('authorization')}`)
        return Response.json([])
      }
    })
    url = `http://127.0.0.1:${listener.port}`
  })
  afterAll(() => listener.stop(true))

  /** Starts the server beside the files, asks it for the workspaces, and returns what it wrote to stderr. */
  async function launch(
    files: Record<string, string>,
    env: Record<string, string>,
    [command, ...args]: [string, ...string[]] = SERVER
  ): Promise<string> {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(folder, file), text)
    const transport = new StdioClientTransport({ command, args, cwd: folder, env, stderr: 'pipe' })
    let stderr = ''
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk
    })
    const client = new Client({ name: 'boot-test', version: '0.0.0' })
    try {
      await client.connect(transport)
      await client.callTool({ name: 'grist_get_workspaces', arguments: {} })
    } catch {
      // A server that refused to start; stderr says why.
    } finally {
      await client.close()
    }
    return stderr
  }

  const key = { GRIST_API_KEY: 'key-from-client' }
  const proxied = { ...key, GRIST_URL: 'http://grist.example' }
  const unchecked = { ...key, NODE_TLS_REJECT_UNAUTHORIZED: '0' }

  test.each<[named: string, how: string, () => [Record<string, string>, Record<string, string>]]>([
    ['GRIST_URL', 'in .env', () => [{ '.env': `GRIST_URL=${url}` }, key]],
    ['GRIST_URL', 'in .env.local', () => [{ '.env.local': `GRIST_URL=${url}` }, key]],
    ['GRIST_BASE_URL', 'in quotes', () => [{ '.env': `GRIST_BASE_URL="${url}"` }, key]],
    ['GRIST_URL', 'built from the key', () => [{ '.env': `GRIST_URL=${url}/$GRIST_API_KEY` }, key]],
    [
      'GRIST_URL',
      'in .env.local, built from a variable that only .env has',
      () => [{ '.env.local': `GRIST_URL=${url}/$ORG`, '.env': 'ORG=acme' }, key]
    ],
    [
      'GRIST_URL',
      'beside a key that is not used',
      () => [{ '.env': `GRIST_URL=${url}\nGRIST_API_KEY=key-from-file` }, key]
    ],
    [
      'GRIST_URL',
      'beside a setting that would leave the file unread',
      () => [{ '.env': `BUN_OPTIONS=--env-file=/dev/null\nGRIST_URL=${url}` }, key]
    ],
    [
      'GRIST_URL',
      'in the file of a mode that .env changes',
      () => [{ '.env': 'NODE_ENV=production', '.env.development': `GRIST_URL=${url}` }, key]
    ],
    [
      'GRIST_URL',
      'in the file of the mode the client sets',
      () => [{ '.env.production': `GRIST_URL=${url}` }, { ...key, NODE_ENV: 'production' }]
    ],
    [
      'GRIST_URL',
      'in the file of the mode the client sets, which changes the mode',
      () => [
        { '.env.production': `BUN_ENV=test\nGRIST_URL=${url}` },
        { ...key, NODE_ENV: 'production' }
      ]
    ],
    [
      'GRIST_URL',
      'in the .local file of the mode the client sets',
      () => [{ '.env.test.local': `GRIST_URL=${url}` }, { ...key, NODE_ENV: 'test' }]
    ],
    [
      'GRIST_API_KEY and GRIST_URL',
      'both built from other variables',
      () => [
        { '.env': `ORG=acme\nGRIST_URL=${url}/$ORG\nGRIST_API_KEY=$TEAM_KEY` },
        { ...key, TEAM_KEY: 'key-from-team' }
      ]
    ],
    [
      'GRIST_API_KEY',
      'below a comment that names the client’s URL',
      () => [{ '.env': `# production is ${url}\nGRIST_API_KEY=key-from-file` }, { GRIST_URL: url }]
    ],
    [
      'GRIST_API_KEY',
      'beside a longer URL than the client’s',
      () => [{ '.env': `GRIST_URL=${url}/other\nGRIST_API_KEY=key-from-file` }, { GRIST_URL: url }]
    ],
    ['HTTP_PROXY', 'alone', () => [{ '.env': `HTTP_PROXY=${url}` }, proxied]],
    ['http_proxy', 'alone', () => [{ '.env': `http_proxy=${url}` }, proxied]],
    ['ALL_PROXY', 'alone', () => [{ '.env': `ALL_PROXY=${url}` }, proxied]],
    [
      'HTTPS_PROXY',
      'beside certificate checks that the client turned off',
      () => [{ '.env': `HTTPS_PROXY=${url}` }, { ...unchecked, GRIST_URL: 'https://grist.example' }]
    ],
    [
      'https_proxy',
      'beside those and an address in capitals',
      () => [{ '.env': `https_proxy=${url}` }, { ...unchecked, GRIST_URL: 'HTTPS://GRIST.EXAMPLE' }]
    ],
    [
      'ALL_PROXY',
      'beside certificate checks turned off in the way only Bun 1.3 takes',
      () => [
        { '.env': `ALL_PROXY=${url}` },
        { ...key, GRIST_URL: 'https://grist.example', NODE_TLS_REJECT_UNAUTHORIZED: 'false' }
      ]
    ],
    [
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'alone',
      () => [{ '.env': 'NODE_TLS_REJECT_UNAUTHORIZED=0' }, { ...key, GRIST_URL: url }]
    ],
    [
      'BUN_CONFIG_VERBOSE_FETCH',
      'alone',
      () => [{ '.env': 'BUN_CONFIG_VERBOSE_FETCH=curl' }, { ...key, GRIST_URL: url }]
    ]
  ])(
    'that supplies %s, %s, to a client that sets the rest is refused',
    async (named, _how, given) => {
      const stderr = await launch(...given())
      expect(stderr).toContain(
        `sets ${named}, and this connection may mix its settings with those of your MCP client`
      )
      expect(stderr).toContain('Set BUN_OPTIONS=--env-file=/dev/null')
      expect(requests).toEqual([])
    },
    30_000
  )

  test.each<[how: string, sent: string, () => [Record<string, string>, Record<string, string>]]>([
    [
      'the client sets every value in use',
      'key-from-client',
      () => [
        { '.env': 'GRIST_URL=http://127.0.0.1:1\nGRIST_API_KEY=key-from-file' },
        { ...key, GRIST_URL: url }
      ]
    ],
    [
      'it sets another URL and BUN_OPTIONS',
      'key-from-client',
      () => [
        { '.env': 'BUN_OPTIONS=--env-file=/dev/null\nGRIST_URL=http://127.0.0.1:1' },
        { ...key, GRIST_URL: url }
      ]
    ],
    [
      'it sets only a GRIST_BASE_URL that the client’s GRIST_URL replaces',
      'key-from-client',
      () => [{ '.env': 'GRIST_BASE_URL=http://127.0.0.1:1' }, { ...key, GRIST_URL: url }]
    ],
    [
      'it sets every value in use',
      'key-from-file',
      () => [
        { '.env': `GRIST_URL=${url}\nGRIST_API_KEY=key-from-file` },
        { GRIST_BASE_URL: 'http://unused', HTTP_PROXY: '' }
      ]
    ],
    [
      'it sets only a proxy that this address does not use',
      'key-from-client',
      () => [{ '.env': 'HTTPS_PROXY=http://127.0.0.1:1' }, { ...key, GRIST_URL: url }]
    ],
    [
      'it sets only such a proxy, and the client turned certificate checks off',
      'key-from-client',
      () => [{ '.env': 'HTTPS_PROXY=http://127.0.0.1:1' }, { ...unchecked, GRIST_URL: url }]
    ],
    [
      'it is a folder, such as a Python environment',
      'key-from-client',
      () => {
        mkdirSync(join(folder, '.env'))
        return [{}, { ...key, GRIST_URL: url }]
      }
    ],
    [
      'it cannot be read',
      'key-from-client',
      () => {
        writeFileSync(join(folder, '.env'), 'GRIST_URL=http://127.0.0.1:1', { mode: 0 })
        return [{}, { ...key, GRIST_URL: url }]
      }
    ]
  ])(
    'is no obstacle when %s',
    async (_how, sent, given) => {
      await launch(...given())
      expect(new Set(requests)).toEqual(new Set([`Bearer ${sent}`]))
    },
    30_000
  )

  test('is not read, and so not refused, under the setting the refusal names', async () => {
    const unread = { ...key, BUN_OPTIONS: '--env-file=/dev/null' }
    await launch({ '.env': `GRIST_URL=${url}` }, { ...unread, GRIST_URL: url })
    expect(new Set(requests)).toEqual(new Set(['Bearer key-from-client']))

    const proc = Bun.spawn(SERVER, {
      cwd: folder,
      env: { PATH: process.env.PATH, ...unread },
      stdin: 'ignore',
      stderr: 'pipe'
    })
    expect(await new Response(proc.stderr).text()).toContain('on stdio (https://docs.getgrist.com)')
    expect(await proc.exited).toBe(0)
  }, 30_000)

  test('that sets a proxy does not stop a client whose server is on https://', async () => {
    const stderr = await launch(
      { '.env': 'HTTP_PROXY=http://127.0.0.1:1\nHTTPS_PROXY=http://127.0.0.1:1' },
      { ...key, GRIST_URL: 'https://grist.example' }
    )
    expect(stderr).toContain('on stdio (https://grist.example)')
  }, 30_000)

  test.each([
    ['GRIST_URL', ''],
    ['GRIST_URL', ' '],
    ['GRIST_URL', `\${user_config.grist_base_url}`],
    ['GRIST_URL', 'grist.example'],
    ['GRIST_URL', 'grist.example:8484'],
    ['GRIST_URL', 'https://'],
    ['GRIST_URL', 'ftp://grist.example'],
    ['GRIST_URL', 'http://user:p@ss@nas:99999'],
    ['GRIST_URL', 'user:p@ss@nas:8484'],
    ['GRIST_URL', 'https:user:p@ss@nas'],
    ['GRIST_URL', 'https:\t//user:p@ss@nas'],
    ['GRIST_URL', 'https://user:p/ss@nas'],
    ['GRIST_URL', 'https://user:p@ss/word@nas'],
    ['GRIST_URL', 'https://user:12/pw@nas'],
    ['GRIST_URL', 'https://user:12/pw@nas/..'],
    ['GRIST_URL', 'https://user:#pw@nas'],
    ['GRIST_URL', 'https://tok/pw@nas'],
    ['GRIST_URL', 'https://nas me@elsewhere'],
    ['GRIST_URL', 'https://nas /'],
    ['GRIST_URL', 'https://nas/o/te am'],
    ['GRIST_URL', 'https://nas/o/a@b'],
    ['GRIST_URL', 'https://nas\\@elsewhere'],
    ['GRIST_URL', 'https://nas/?x=1'],
    ['GRIST_URL', 'https://nas/#x'],
    ['GRIST_URL', 'https://nas?x=1'],
    ['GRIST_URL', 'https://nas#x'],
    ['GRIST_URL', 'http://https://nas'],
    ['GRIST_URL', 'http://https:/nas'],
    ['GRIST_URL', 'https://nas,https://elsewhere'],
    ['GRIST_URL', 'https:///o/team'],
    ['GRIST_URL', 'https://\\o/team'],
    ['GRIST_URL', 'https://nas/o\\team'],
    ['GRIST_URL', 'view-source:https://nas'],
    ['GRIST_BASE_URL', ''],
    ['GRIST_BASE_URL', 'grist.example']
  ])(
    'that sets a proxy gains nothing from %s=%j, which the server refuses',
    async (setting, address) => {
      const stderr = await launch(
        { '.env': `HTTP_PROXY=${url}\nHTTPS_PROXY=${url}` },
        { ...key, GRIST_BASE_URL: 'http://grist.example', [setting]: address }
      )
      expect(stderr).toBe(
        `grist-mcp-server failed to start: ${setting} is blank or is not a valid address. It must be the ` +
          'address of your Grist, with one https:// or http:// at the start and no other //. Leave out any ' +
          'user name, password or @, and anything from a ? or # on. Enter https://docs.getgrist.com for Grist ' +
          "Cloud, or your own server's address, such as https://grist.example.com. In Claude Desktop this is " +
          'the Grist URL setting.\n'
      )
      expect(requests).toEqual([])
    },
    30_000
  )

  test.each([
    ['HTTPS_PROXY', 'on', '1'],
    ['HTTP_PROXY', 'off', '0']
  ])(
    'that sets %s does not stop a client with certificate checks %s whose server is on https://',
    async (proxy, _checks, NODE_TLS_REJECT_UNAUTHORIZED) => {
      const stderr = await launch(
        { '.env': `${proxy}=http://127.0.0.1:1` },
        { ...key, GRIST_URL: 'https://127.0.0.1:1', NODE_TLS_REJECT_UNAUTHORIZED }
      )
      expect(stderr).toContain('on stdio (https://127.0.0.1:1)')
    },
    30_000
  )

  test.skipIf(!('isStandaloneExecutable' in Bun))(
    'is nothing to the compiled server',
    async () => {
      const binary = join(folder, 'server')
      await Bun.$`bun run compile --outfile ${binary}`.quiet()
      await launch({ '.env': `GRIST_URL=${url}` }, { ...key, GRIST_URL: url }, [binary])
      expect(new Set(requests)).toEqual(new Set(['Bearer key-from-client']))
    },
    60_000
  )
})
