const fs = require('fs')
const path = require('path')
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
