const fs = require('fs')
const path = require('path')
const childProcess = require('child_process')
const { tmpdir } = require('os')
const axios = require('axios')
const logger = require('../index')

describe('Kantan Logger', () => {
  beforeEach(() => {
    // Spy on fs.appendFileSync so we can intercept log writes
    jest.spyOn(fs, 'appendFileSync').mockImplementation(() => {})
    // Reset logger options between tests
    logger.echoToConsole = false
    logger.useJSON = false
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('writes plain text log when useJSON is false', () => {
    // Call the default log function.
    logger.log('test plain text message')
    expect(fs.appendFileSync).toHaveBeenCalledTimes(1)

    const [filePath, payload] = fs.appendFileSync.mock.calls[0]
    // Ensure the file extension is .log
    expect(path.extname(filePath)).toBe('.log')
    expect(payload).toContain('test plain text message')
  })

  test('writes json log when useJSON is true', async () => {
    // Set useJSON flag to true
    logger.useJSON = true

    // Use one of the log levels – for example, "info" is dynamically created.
    await logger.info({ test: 'json message' })

    expect(fs.appendFileSync).toHaveBeenCalledTimes(1)

    const [filePath, payload] = fs.appendFileSync.mock.calls[0]
    // Ensure the file extension is .jsonl
    expect(path.extname(filePath)).toBe('.jsonl')
    // The payload should be a valid JSON string ending with a newline.
    expect(payload.endsWith('\n')).toBe(true)
    expect(() => JSON.parse(payload)).not.toThrow()

    const parsed = JSON.parse(payload)
    // Check the object inside the messages array
    expect(parsed.messages[0].test).toBe('json message')
  })

  test('handles multiple log levels and queues items', async () => {
    // Test using a different log level, e.g. "success"
    logger.useJSON = true
    await logger.success({ status: 'ok' }, 'final message')
    expect(fs.appendFileSync).toHaveBeenCalledTimes(1)
    const [filePath, payload] = fs.appendFileSync.mock.calls[0]
    expect(path.extname(filePath)).toBe('.jsonl')
    const parsed = JSON.parse(payload)
    expect(parsed.level).toBe('success')
    expect(parsed.messages).toContainEqual({ status: 'ok' })
    expect(parsed.messages).toContain('final message')
  })
})

describe('config validation (warnOnConfig)', () => {
  let warn
  beforeEach(() => {
    jest.spyOn(fs, 'existsSync').mockReturnValue(false)
    jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {})
    warn = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(() => jest.restoreAllMocks())
  const msgs = () => warn.mock.calls.map(c => String(c[0])).join('\n')

  test('warns when useJSON is false (ingesters read only *.jsonl)', () => {
    logger.create({ title: 'X', useJSON: false })
    expect(msgs()).toContain('useJSON:false')
  })
  test('warns when a dated run puts the date mid-filename (rolling)', () => {
    logger.create({ title: 'X', useJSON: true, useDateDirectories: false })
    expect(msgs()).toContain('rolling')
  })
  test('warns when a continuous log has no [env] tag', () => {
    logger.create({
      title: 'MyApp',
      useJSON: true,
      useDateDirectories: false,
      useTimeInTitle: false
    })
    expect(msgs()).toContain('[env]')
  })
  test('silent for a conforming dated logger', () => {
    logger.create({ title: 'MyApp', useJSON: true })
    expect(warn).not.toHaveBeenCalled()
  })
  test('silent for a conforming continuous logger', () => {
    logger.create({
      title: 'MyApp [production]',
      useJSON: true,
      useDateDirectories: false,
      useTimeInTitle: false
    })
    expect(warn).not.toHaveBeenCalled()
  })
  test('validateConfig:false silences all checks', () => {
    logger.create({ validateConfig: false })
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('audit()', () => {
  let append
  let warn
  beforeEach(() => {
    jest.spyOn(fs, 'existsSync').mockReturnValue(false)
    jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {})
    append = jest.spyOn(fs, 'appendFileSync').mockImplementation(() => {})
    warn = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(() => jest.restoreAllMocks())
  const lastCall = () => append.mock.calls[append.mock.calls.length - 1]
  const good = () =>
    logger.create({ title: 'App [test]', useDateDirectories: false, useTimeInTitle: false })

  test('emits Item/ItemType_ID/Success/App_ID at the top level of a .jsonl line', () => {
    good().audit({
      Success: true,
      Item: 'SO-123',
      ItemType_ID: 4,
      App_ID: 'app-x'
    })
    const [filePath, payload] = lastCall()
    expect(filePath.endsWith('.jsonl')).toBe(true)
    const o = JSON.parse(payload)
    expect(o.Item).toBe('SO-123')
    expect(o.ItemType_ID).toBe(4)
    expect(o.Success).toBe(true)
    expect(o.App_ID).toBe('app-x')
    expect(o.channel).toBe('App [test]')
  })
  test('warns when a required field is missing', () => {
    good().audit({ Item: 'SO-1' })
    expect(warn.mock.calls.map(c => String(c[0])).join('\n')).toContain('ItemType_ID')
  })
  test('batch markers share the run id at ItemType 16', () => {
    const l = good()
    l.auditBatchStart('run-9')
    l.auditBatchEnd('run-9', { Success: false })
    const start = JSON.parse(append.mock.calls[0][1])
    const end = JSON.parse(lastCall()[1])
    expect(start.ItemType_ID).toBe(16)
    expect(start.Item).toBe('run-9')
    expect(end.ItemType_ID).toBe(16)
    expect(end.Item).toBe('run-9')
    expect(end.Success).toBe(false)
  })
})

describe('reading through the proxy', () => {
  test('a plain property comes back as its value; a method comes back bound', () => {
    logger.useJSON = false

    expect(logger.useJSON).toBe(false)
    expect(typeof logger.logPath).toBe('string')
    expect(typeof logger.log).toBe('function')
  })
})

describe('loaded from an ES module entry, where require.main is undefined', () => {
  const { execFileSync } = require('child_process')
  const os = require('os')
  const { pathToFileURL } = require('url')
  const kantanUrl = pathToFileURL(path.resolve(__dirname, '../index.js')).href
  let dir = ''

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kantan-esm-')))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('loads, and logs beside the entry script', () => {
    const entry = path.join(dir, 'entry.mjs')
    fs.writeFileSync(entry, `import kantan from '${kantanUrl}'\nconsole.log(kantan.logPath)\n`)

    const out = execFileSync(process.execPath, [entry], { cwd: os.tmpdir(), encoding: 'utf8' })

    expect(out.trim()).toBe(path.join(dir, 'logs'))
  })

  test('with no entry script (node -e), logs under the working directory', () => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import('${kantanUrl}').then(m => console.log(m.default.logPath))`
      ],
      { cwd: dir, encoding: 'utf8' }
    )

    expect(out.trim()).toBe(path.join(dir, 'logs'))
  })
})

// Shared setup for the tests below: no real folders, writes captured, warnings silenced
const mockFiles = () => {
  jest.spyOn(fs, 'existsSync').mockReturnValue(false)
  jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {})
  jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  return jest.spyOn(fs, 'appendFileSync').mockImplementation(() => {})
}
const stderrText = () => process.stderr.write.mock.calls.map(c => String(c[0])).join('\n')
const writtenObjects = append => append.mock.calls.map(c => JSON.parse(c[1]))

describe('showMemoryUsage', () => {
  afterEach(() => jest.restoreAllMocks())

  test('reports resident memory in MB', () => {
    const append = mockFiles()
    jest.spyOn(process, 'memoryUsage').mockReturnValue({ rss: 50 * 1024 * 1024 })
    const l = logger.create({ title: 'Mem [test]', useJSON: false, showMemoryUsage: true })

    l.info('x')

    expect(append.mock.calls[0][1]).toContain('(50.00 MB)')
  })

  test('adds memoryMB to JSON lines', () => {
    const append = mockFiles()
    jest.spyOn(process, 'memoryUsage').mockReturnValue({ rss: 50.5 * 1024 * 1024 })
    const l = logger.create({ title: 'Mem [test]', showMemoryUsage: true })

    l.info('x')

    expect(writtenObjects(append)[0].memoryMB).toBe(50.5)
  })

  test('JSON lines have no memoryMB field when showMemoryUsage is off', () => {
    const append = mockFiles()
    const l = logger.create({ title: 'Mem [test]' })

    l.info('x')

    expect(writtenObjects(append)[0]).not.toHaveProperty('memoryMB')
  })
})

describe('values a plain JSON copy cannot handle', () => {
  let append
  beforeEach(() => {
    append = mockFiles()
  })
  afterEach(() => jest.restoreAllMocks())
  const l = () => logger.create({ title: 'Values [test]' })

  test('a circular object is logged instead of throwing', () => {
    const a = { name: 'a' }
    a.self = a

    expect(() => l().info(a)).not.toThrow()
    const [o] = writtenObjects(append)
    expect(o.messages[0].name).toBe('a')
    expect(o.messages[0].self).toBeUndefined()
  })

  test('a circular audit record is logged instead of throwing', () => {
    const record = { Success: true, Item: 'SO-1', ItemType_ID: 4 }
    record.self = record

    expect(() => l().audit(record)).not.toThrow()
    expect(writtenObjects(append)[0].Item).toBe('SO-1')
  })

  test('a BigInt is logged as a string', () => {
    l().info({ n: 10n })

    expect(writtenObjects(append)[0].messages[0].n).toBe('10')
  })

  test('an object passed twice (not circular) is still written twice', () => {
    const o = { id: 1 }

    l().info(o, o)

    expect(writtenObjects(append)[0].messages).toEqual([{ id: 1 }, { id: 1 }])
  })
})

describe('minLevel', () => {
  let append
  beforeEach(() => {
    append = mockFiles()
  })
  afterEach(() => jest.restoreAllMocks())

  test('writes the named level and every level listed after it', () => {
    const l = logger.create({ title: 'Min [test]', minLevel: 'warning' })

    l.success('s')
    l.verbose('v')
    l.info('i')
    l.warning('w')
    l.error('e')

    expect(writtenObjects(append).map(o => o.level)).toEqual(['warning', 'error'])
  })

  test('log(), unlisted names and audit() always write', () => {
    const l = logger.create({ title: 'Min [test]', minLevel: 'error' })

    l.log('plain')
    l.notALevel('routed to log')
    l.audit({ Success: true, Item: 'SO-1', ItemType_ID: 4 })

    expect(writtenObjects(append).map(o => o.level)).toEqual(['log', 'log', 'audit'])
  })

  test('without minLevel every level writes', () => {
    const l = logger.create({ title: 'Min [test]' })

    l.verbose('v')
    l.error('e')

    expect(append).toHaveBeenCalledTimes(2)
  })

  test('a level below minLevel still sends its webhook', () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: 'ok' })
    const l = logger.create({
      title: 'Min [test]',
      minLevel: 'error',
      logLevelWebhooks: { info: 'http://hook.test/info' }
    })

    l.info({ id: 1 }, 'msg')

    expect(append).not.toHaveBeenCalled()
    expect(post).toHaveBeenCalledWith(
      'http://hook.test/info',
      expect.objectContaining({ id: 1, level: 'info', message: 'msg' })
    )
  })

  test('warns about a minLevel that is not one of logLevels, and writes everything', () => {
    const l = logger.create({ title: 'Min [test]', minLevel: 'loud' })

    l.verbose('v')

    expect(stderrText()).toContain('minLevel "loud"')
    expect(append).toHaveBeenCalledTimes(1)
  })
})

describe('pruning old logs', () => {
  let prune
  beforeEach(() => {
    mockFiles()
    fs.existsSync.mockReturnValue(true)
    prune = jest
      .spyOn(Object.getPrototypeOf(logger), 'pruneOldEntries')
      .mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  test('checks a log folder at most once an hour', () => {
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    const options = { title: 'Prune [test]', directory: `prune-${now}-hourly` }

    logger.create(options)
    logger.create(options)
    expect(prune).toHaveBeenCalledTimes(1)

    clock.mockReturnValue(now + 60 * 60 * 1000)
    logger.create(options)
    expect(prune).toHaveBeenCalledTimes(2)
  })

  test('with daysTillDelete: 0 it checks on every create()', () => {
    const options = { title: 'Prune [test]', directory: `prune-${Date.now()}-zero`, daysTillDelete: 0 }

    logger.create(options)
    logger.create(options)

    expect(prune).toHaveBeenCalledTimes(2)
  })
})

describe('asyncWrites', () => {
  let appendSync
  let appendAsync
  beforeEach(() => {
    appendSync = mockFiles()
    appendAsync = jest.spyOn(fs.promises, 'appendFile').mockResolvedValue()
  })
  afterEach(() => jest.restoreAllMocks())
  const l = () => logger.create({ title: 'Async [test]', asyncWrites: true })
  const messagesIn = payload => payload.trim().split('\n').map(line => JSON.parse(line).messages[0])

  test('writes on a later tick, one write per file, in order', async () => {
    const log = l()
    log.info('one')
    log.info('two')
    log.info('three')

    expect(appendSync).not.toHaveBeenCalled()
    expect(appendAsync).not.toHaveBeenCalled()

    await log.flush()

    expect(appendAsync).toHaveBeenCalledTimes(1)
    expect(messagesIn(appendAsync.mock.calls[0][1])).toEqual(['one', 'two', 'three'])
  })

  test('lines logged during a write go in the next write', async () => {
    let finishFirst
    appendAsync.mockImplementationOnce(
      () => new Promise(resolve => {
        finishFirst = resolve
      })
    )
    const log = l()

    log.info('one')
    await new Promise(setImmediate)
    expect(appendAsync).toHaveBeenCalledTimes(1)

    log.info('two')
    finishFirst()
    await log.flush()

    expect(appendAsync).toHaveBeenCalledTimes(2)
    expect(messagesIn(appendAsync.mock.calls[1][1])).toEqual(['two'])
  })

  test('a failed write is reported on stderr, not thrown', async () => {
    appendAsync.mockRejectedValue(new Error('disk full'))
    const log = l()

    log.info('x')

    await expect(log.flush()).resolves.toBeUndefined()
    expect(stderrText()).toContain('disk full')
  })

  test('flush() resolves at once without asyncWrites', async () => {
    const log = logger.create({ title: 'Sync [test]' })

    log.info('x')

    expect(appendSync).toHaveBeenCalledTimes(1)
    await expect(log.flush()).resolves.toBeUndefined()
  })
})

describe('asyncWrites when the process ends right after logging', () => {
  const kantanPath = path.resolve(__dirname, '../index.js')
  let dir = ''

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'kantan-exit-')))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test.each([
    ['process.exit()', 'process.exit(0)'],
    ['an uncaught error', "throw new Error('boom')"]
  ])('lines still waiting are written on %s', (name, ending) => {
    const entry = path.join(dir, 'entry.js')
    fs.writeFileSync(
      entry,
      [
        `const kantan = require(${JSON.stringify(kantanPath)})`,
        "const options = { title: 'Exit [test]', useDateDirectories: false, useTimeInTitle: false }",
        'const l = kantan.create({ ...options, asyncWrites: true })',
        "l.info('one')",
        "l.info('two')",
        "l.info('three')",
        ending
      ].join('\n')
    )

    try {
      childProcess.execFileSync(process.execPath, [entry], { cwd: dir, stdio: 'pipe' })
    } catch (e) {
      // the uncaught-error case exits non-zero
    }

    const written = fs.readFileSync(path.join(dir, 'logs', 'Exit [test].jsonl'), 'utf8')
    const messages = written.trim().split('\n').map(line => JSON.parse(line).messages[0])
    expect(messages).toEqual(['one', 'two', 'three'])
  })
})

describe('webhookRetries', () => {
  let post
  beforeEach(() => {
    jest.useFakeTimers()
    mockFiles()
    post = jest.spyOn(axios, 'post')
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })
  const hook = webhookRetries => logger.create({
    title: 'Hook [test]',
    logLevelWebhooks: { error: 'http://hook.test/error' },
    webhookRetries
  })
  const httpError = status => Object.assign(new Error(`HTTP ${status}`), {
    response: { status, statusText: `Status ${status}`, data: '' }
  })

  test('retries a 503 after 1 s then 2 s, then succeeds', async () => {
    post
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValue({ data: 'ok' })

    const result = hook(3).webhook({ level: 'error' })
    await jest.advanceTimersByTimeAsync(999)
    expect(post).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1 + 2000)

    await expect(result).resolves.toContain("'ok'")
    expect(post).toHaveBeenCalledTimes(3)
  })

  test('retries a network error (no response)', async () => {
    post.mockRejectedValueOnce(new Error('ECONNREFUSED')).mockResolvedValue({ data: 'ok' })

    const result = hook(1).webhook({ level: 'error' })
    await jest.advanceTimersByTimeAsync(1000)

    await expect(result).resolves.toContain("'ok'")
    expect(post).toHaveBeenCalledTimes(2)
  })

  test('does not retry a 400', async () => {
    post.mockRejectedValue(httpError(400))

    const result = await hook(3).webhook({ level: 'error' })

    expect(result).toContain('(400)')
    expect(post).toHaveBeenCalledTimes(1)
  })

  test('by default a failure is not retried', async () => {
    post.mockRejectedValue(httpError(503))

    const result = await hook(undefined).webhook({ level: 'error' })

    expect(result).toContain('(503)')
    expect(post).toHaveBeenCalledTimes(1)
  })

  test('the final failure is reported on stderr when echoToConsole is on', async () => {
    post.mockRejectedValue(httpError(400))
    const l = logger.create({
      title: 'Hook [test]',
      echoToConsole: true,
      logLevelWebhooks: { error: 'http://hook.test/error' }
    })
    jest.spyOn(console, 'log').mockImplementation(() => {})

    await l.webhook({ level: 'error' })

    expect(stderrText()).toContain('webhook to http://hook.test/error failed')
  })
})
