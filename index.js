/*
 * @name       kantan-logger
 * @author     Will Shostak <william.shostak@gmail.com> - Matt Shostak <matthewpshostak@gmail.com>
 * @license    ISC License
 */
const fs = require('fs')
const path = require('path')
const util = require('util')
const axios = require('axios')
const dateformat = require('dateformat')

const toStderr = (...args) => process.stderr.write(`${util.format(...args)}\n`)

const DAY_MS = 86400 * 1000
const MB = 1024 * 1024
const WEBHOOK_RETRY_BASE_MS = 1000

// A log folder is checked for expired files at most once an hour. Retention is counted in days,
// and with one logger per request, checking on every create() walked the whole folder each time.
const PRUNE_INTERVAL_MS = 60 * 60 * 1000
const lastPruned = new Map() // "<log folder>|<days kept>" -> when it was last checked

// Loggers with asyncWrites whose lines are not all written yet
const pendingWriters = new Set()

// Joins consecutive lines bound for the same file, keeping their order, so each run is one write
const groupByFile = entries => entries.reduce((groups, { filePath, payload }) => {
  const last = groups[groups.length - 1]
  if (last && last.filePath === filePath) {
    last.payload += payload
  } else {
    groups.push({ filePath, payload })
  }
  return groups
}, [])

// Lines still waiting when the process exits (process.exit(), an uncaught error) are written
// synchronously here. A write already in progress at that moment can be lost: await flush() first.
let exitHookInstalled = false
const installExitHook = () => {
  if (exitHookInstalled) {
    return
  }
  exitHookInstalled = true
  process.on('exit', () => {
    pendingWriters.forEach(writer => {
      groupByFile(writer.pending.splice(0)).forEach(({ filePath, payload }) => {
        try {
          fs.appendFileSync(filePath, payload)
        } catch (e) {
          toStderr(`[kantan-logger] could not write ${filePath}: ${e.message}`)
        }
      })
    })
  })
}

// Proxy handler enables dynamic log level methods (e.g., logger.custom() -> logger.log())
const handler = {
  get(target, propKey) {
    if (typeof target[propKey] === 'undefined') {
      target[propKey] = target.log
    }
    return typeof target[propKey] === 'function' ? target[propKey].bind(target) : target[propKey]
  }
}

class Kantan {
  constructor({
    title = '',
    location = '',
    directory = 'logs',
    logLevels = ['success', 'verbose', 'info', 'warning', 'error'],
    logLevelWebhooks = {},
    useTimeInTitle = true,
    useDateDirectories = true,
    daysTillDelete = 7,
    prettyJSON = true,
    prettyText = true,
    showMemoryUsage = false,
    echoToConsole = false,
    useJSON = true,
    validateConfig = true,
    minLevel = null,
    asyncWrites = false,
    webhookRetries = 0
  } = {}) {
    this.title = title
    this.location = location
    this.directory = directory
    this.logLevels = [...new Set(logLevels), 'log'] // Ensure 'log' is always available
    this.logLevelWebhooks = logLevelWebhooks
    this.useTimeInTitle = useTimeInTitle
    this.useDateDirectories = useDateDirectories
    this.daysTillDelete = daysTillDelete
    this.prettyJSON = prettyJSON
    this.prettyText = prettyText
    this.showMemoryUsage = showMemoryUsage
    this.echoToConsole = echoToConsole
    this.useJSON = useJSON
    this.validateConfig = validateConfig
    this.minLevel = minLevel
    this.asyncWrites = asyncWrites
    this.webhookRetries = webhookRetries
    this.paused = false
    this.queue = []
    this.backQueue = []
    this.pending = [] // asyncWrites: lines formatted but not yet handed to the file system
    this.writing = null // asyncWrites: the write in progress

    // Initialize timestamps
    this.now = new Date()
    this.dateStampString = 'mm-dd-yy'
    this.timeStampString = 'HH.MM.ss.l'
    this.dateStamp = dateformat(this.now, this.dateStampString)
    this.logTextString = useDateDirectories
      ? this.timeStampString
      : `${this.dateStampString} ${this.timeStampString}`
    this.timeStamp = dateformat(this.now, this.timeStampString)

    // An ES module entry leaves require.main undefined
    // (https://nodejs.org/api/modules.html#accessing-the-main-module)
    const entry = (require.main && require.main.filename) || process.argv[1] || ''
    const base = entry ? path.dirname(entry) : process.cwd()

    this.logPath = path.join(`${base}/${location}${directory}`)
    this.logPathWithDate = useDateDirectories
      ? path.join(`${this.logPath}/${this.dateStamp}`)
      : this.logPath

    this.createFolder()
    this.removeOldLogs()
    this.setLogLevels()
    this.startLog()
  }

  removeOldLogs() {
    const days = Number.isFinite(this.daysTillDelete) ? Math.max(0, this.daysTillDelete) : 7
    const now = Date.now()
    const cutoffMs = now - days * DAY_MS

    // Skip if this folder was checked recently. With daysTillDelete:0 every create() still checks.
    const key = `${path.resolve(this.logPath)}|${days}`
    const checked = lastPruned.get(key)
    if (checked !== undefined && now - checked < Math.min(PRUNE_INTERVAL_MS, days * DAY_MS)) {
      return
    }

    if (fs.existsSync(this.logPath)) {
      lastPruned.set(key, now)
      try {
        this.pruneOldEntries(this.logPath, cutoffMs)
      } catch (e) {
        if (this.echoToConsole) {
          toStderr('removeOldLogs error:', e)
        }
      }
    }
  }

  // Recursively remove old files/dirs but preserve current date directory structure
  pruneOldEntries(dir, cutoffMs) {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      if (this.echoToConsole) {
        toStderr(`pruneOldEntries: readdir failed for ${dir}: ${e.message}`)
      }
    }

    const currentDateDirAbs = path.resolve(this.logPathWithDate)

    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const fullAbs = path.resolve(full)
      let toConsole = false
      let stat

      try {
        stat = fs.lstatSync(fullAbs) // Use lstat to not follow symlinks
      } catch (e) {
        toConsole = `pruneOldEntries: stat failed for ${fullAbs}: ${e.message}`
      }

      if (stat) {
        // Remove old symlinks without following them
        if (stat.isSymbolicLink()) {
          if (stat.mtimeMs < cutoffMs) {
            try {
              fs.unlinkSync(fullAbs)
            } catch (e) {
              toConsole = `pruneOldEntries: unlink symlink failed for ${fullAbs}: ${e.message}`
            }
          }
        } else if (stat.isDirectory()) {
          if (fullAbs === currentDateDirAbs) {
            // Clean contents of current date dir but don't remove the dir itself
            this.pruneOldEntries(fullAbs, cutoffMs)
          } else if (stat.mtimeMs < cutoffMs) {
            // Remove old directories completely
            try {
              fs.rmSync(fullAbs, { recursive: true, force: true })
            } catch (e) {
              toConsole = `pruneOldEntries: rm dir failed for ${fullAbs}: ${e.message}`
            }
          } else {
            // Clean newer directories and try to remove if empty
            this.pruneOldEntries(fullAbs, cutoffMs)
            try {
              fs.rmdirSync(fullAbs)
            } catch {
              // not empty or in use; keep
            }
          }
        } else if (stat.mtimeMs < cutoffMs) {
          // Remove old files
          try {
            fs.unlinkSync(fullAbs)
          } catch (e) {
            toConsole = `pruneOldEntries: unlink failed for ${fullAbs}: ${e.message}`
          }
        }
      }

      if (toConsole && this.echoToConsole) {
        toStderr(toConsole)
      }
    }
  }

  // Resume queue processing by merging backQueue with main queue
  resumeQueue() {
    this.queue = [...this.queue, ...this.backQueue]
    this.backQueue = []
    this.paused = false
    this.appendToLogs()
  }

  // Add item to front of backQueue
  cutInQueue(args) {
    this.backQueue.unshift(args)
  }

  // Add to appropriate queue based on paused state
  pushToQueue(args) {
    if (this.paused) {
      this.backQueue.push(args)
    } else {
      this.queue.push(args)
      this.appendToLogs()
    }
  }

  // Process all queued log entries
  appendToLogs() {
    while (this.queue.length) {
      const { logTitle, logText, logObject, logArgs } = this.queue.shift()
      const useJSON = this.useJSON && logObject
      const ext = useJSON ? 'jsonl' : 'log'
      const filePath = path.join(`${this.logPathWithDate}/${logTitle}.${ext}`)
      const payload = useJSON
        ? `${JSON.stringify(logObject, this.getCircularReplacer())}\n`
        : `${logText.replace('\\n"', '": ')}\n`

      if (this.asyncWrites) {
        this.pending.push({ filePath, payload })
      } else {
        fs.appendFileSync(filePath, payload)
      }

      if (this.echoToConsole) {
        // eslint-disable-next-line no-console
        console.log(logArgs || logText)
      }
    }
    if (this.asyncWrites) {
      this.scheduleWrite()
    }
  }

  // asyncWrites: lines collect in this.pending and are written on a later tick, one write per
  // file per batch instead of one blocking write per line. Lines logged mid-write go in the next.
  scheduleWrite() {
    if (this.writing || !this.pending.length) {
      return
    }
    pendingWriters.add(this)
    installExitHook()
    this.writing = new Promise(resolve => {
      setImmediate(resolve)
    })
      .then(() => this.writePending())
      .finally(() => {
        this.writing = null
        if (this.pending.length) {
          this.scheduleWrite()
        } else {
          pendingWriters.delete(this)
        }
      })
  }

  // Writes the waiting lines file by file, in order. A failed write is reported, never thrown.
  writePending() {
    const write = ({ filePath, payload }) => {
      const report = e => toStderr(`[kantan-logger] could not write ${filePath}: ${e.message}`)
      return fs.promises.appendFile(filePath, payload).catch(report)
    }
    return groupByFile(this.pending.splice(0))
      .reduce((chain, group) => chain.then(() => write(group)), Promise.resolve())
  }

  // Resolves once every line logged so far is in its file; at once unless asyncWrites is on.
  async flush() {
    while (this.writing) {
      // eslint-disable-next-line no-await-in-loop
      await this.writing
    }
  }

  // Create dynamic log level methods
  setLogLevels() {
    this.logLevels.forEach(logLevel => {
      this[logLevel] = (...args) => {
        const webhookUrl = this.logLevelWebhooks[logLevel]
        const sendWebhook = Boolean(webhookUrl) && typeof args[0] === 'object'
        const write = this.shouldWrite(logLevel)
        if (!write && !sendWebhook) {
          return
        }

        const logArgs = this.copyArgs(args)

        if (write) {
          const levelText = `${logLevel.toUpperCase()}:`
          const { logTitle, logText, memoryMB } = this.setLogTitleText([levelText, ...args])
          const now = new Date()
          const timestamp = now.getTime()
          const logOutput = {
            logTitle,
            logText,
            logLevel,
            logObject: {
              level: logLevel,
              time: this.useJSON ? timestamp : dateformat(new Date(), this.logTextString),
              channel: this.title,
              ...(memoryMB !== null && { memoryMB }),
              messages: logArgs
            }
          }

          this.pushToQueue(logOutput)
        }

        // Send webhook if configured for this log level (minLevel does not stop it)
        if (sendWebhook) {
          const [firstArg, ...rest] = logArgs
          const params = {
            ...firstArg,
            level: logLevel,
            message: this.setLogMessage(rest)
          }

          this.webhook(params).catch(err => {
            if (this.echoToConsole) {
              toStderr('Webhook failed:', err)
            }
          })
        }
      }
    })
  }

  // minLevel follows the order of logLevels: 'warning' writes warning and every level after it.
  // log() has no level (unlisted method names route to it), so it always writes, as does audit().
  shouldWrite(logLevel) {
    if (logLevel === 'log' || this.minLevel === null || this.minLevel === undefined) {
      return true
    }
    const min = this.logLevels.indexOf(this.minLevel)
    return min < 0 || this.logLevels.indexOf(logLevel) >= min
  }

  // Plain JSON.stringify. Only when that throws (a circular reference, a BigInt) does it fall back
  // to the replacer, so output for everything that worked before stays exactly the same.
  safeStringify(value) {
    try {
      return JSON.stringify(value)
    } catch (e) {
      return JSON.stringify(value, this.getCircularReplacer())
    }
  }

  // JSON copy of the log arguments, as written to the file and posted to webhooks
  copyArgs(args) {
    return JSON.parse(this.safeStringify(args))
  }

  // POST params to the level's webhook. Never rejects: resolves with a one-line result.
  // With webhookRetries, network errors, 429 and 5xx are retried after 1 s, 2 s, 4 s, ...
  async webhook(params, attempt = 0) {
    const { level } = params
    const url = this.logLevelWebhooks[level]
    try {
      const response = await axios.post(url, params)
      return `${url} - '${response.data}'`
    } catch (error) {
      const { status, statusText, data } = error.response || {
        data: error.message,
        statusText: 'Service Unavailable',
        status: 503
      }
      const retries = Number.isInteger(this.webhookRetries) ? Math.max(0, this.webhookRetries) : 0
      const retryable = !error.response || status === 429 || status >= 500
      if (retryable && attempt < retries) {
        await new Promise(resolve => {
          setTimeout(resolve, WEBHOOK_RETRY_BASE_MS * 2 ** attempt)
        })
        return this.webhook(params, attempt + 1)
      }
      const errorMessage = data && typeof data === 'string' ? `'${data}' ` : ''
      const webhookLog = `${errorMessage}${statusText} (${status})`
      if (this.echoToConsole) {
        toStderr(`[kantan-logger] webhook to ${url} failed: ${webhookLog}`)
      }
      return webhookLog
    }
  }

  // Add initial time marker log entry
  startLog() {
    if ((!this.useTimeInTitle || !this.useDateDirectories) && !this.useJSON) {
      this.pushToQueue({
        logTitle: this.title,
        logText: `---------- ========== [${dateformat(new Date(), this.logTextString)}] ========== ----------`,
        logObject: {
          level: '** Time Marker **',
          time: dateformat(new Date(), this.logTextString),
          channel: this.title
        }
      })
    }
  }

  // Build log title and formatted text with timestamp
  setLogTitleText(logs) {
    let logText = `[${dateformat(new Date(), this.logTextString)}] `
    let logTitle = `${this.title}`
    this.createFolder()
    if (this.useTimeInTitle || !this.title.length) {
      logTitle += ` ${this.dateStamp} ${this.timeStamp}`
    }
    const memoryMB = this.showMemoryUsage
      ? Number((process.memoryUsage().rss / MB).toFixed(2))
      : null
    if (memoryMB !== null) {
      logText += `(${memoryMB.toFixed(2)} MB) `
    }
    logText += this.setLogMessage(logs)
    return { logText, logTitle, memoryMB }
  }

  // Warn (never throw) when a config will silently mis-file logs in a log ingester that reads
  // *.jsonl files and dated paths. Non-fatal by design: a logger must never crash its app.
  // Opt out per-instance with validateConfig:false.
  warnOnConfig() {
    if (!this.validateConfig) {
      return
    }
    const warn = m => toStderr(`[kantan-logger] ${m}`)
    if (!this.useJSON) {
      warn(
        'useJSON:false writes ".log" — log ingesters that read only "*.jsonl" never pick these logs up. Set useJSON:true for an observable app.'
      )
    }
    if (this.useDateDirectories === false && this.useTimeInTitle === true) {
      warn(
        'useDateDirectories:false + useTimeInTitle:true puts the date mid-filename ("<title> <date> <time>"), which a log ingester files as a rolling log, not a dated run. Use useDateDirectories:true for dated runs, or useTimeInTitle:false with a "[env]" tag in the title for a continuous log.'
      )
    }
    if (
      this.useDateDirectories === false &&
      this.useTimeInTitle === false &&
      !/\[[^\]]+\]/.test(this.title)
    ) {
      warn(
        'a continuous log (useDateDirectories:false) needs a "[env]" tag in its title (e.g. "MyApp [production]") to tell it apart from an object-named run.'
      )
    }
    if (!String(this.title).trim()) {
      warn(
        'empty title -> blank "channel" label and an unnamed log file; set a title to identify this stream.'
      )
    }
    const hasMinLevel = this.minLevel !== null && this.minLevel !== undefined
    if (hasMinLevel && !this.logLevels.includes(this.minLevel)) {
      warn(
        `minLevel "${this.minLevel}" is not one of logLevels (${this.logLevels.join(', ')}), so every level is written.`
      )
    }
  }

  // Emit an audit completion record: the structured line a log ingester keys object search and health on.
  // Required: Success, Item (the object id), ItemType_ID. App_ID is required for node-red apps.
  // Extra fields pass through. Warn-only on gaps (never throws - must not crash a run mid-item).
  audit(record = {}) {
    if (this.validateConfig) {
      const missing = ['Success', 'Item', 'ItemType_ID'].filter(k => {
        const v = record[k]
        return (
          v === undefined ||
          (typeof v === 'object' && !v) ||
          (k === 'Item' && String(v).trim() === '')
        )
      })
      if (missing.length) {
        toStderr(
          `[kantan-logger] audit() is missing ${missing.join(', ')} - audit records are keyed on Item + ItemType_ID + Success.`
        )
      }
      if (!this.useJSON) {
        toStderr(
          '[kantan-logger] audit() needs useJSON:true - audit fields survive only in JSONL; a .log line drops them and is not ingested.'
        )
      }
    }
    const { logTitle } = this.setLogTitleText(['AUDIT:'])
    const logObject = {
      ...record,
      level: 'audit',
      time: this.useJSON ? new Date().getTime() : dateformat(new Date(), this.logTextString),
      channel: this.title
    }
    this.pushToQueue({
      logTitle,
      logText: `AUDIT: ${this.safeStringify(record)}`,
      logObject,
      logArgs: [record]
    })
  }

  // Batch runs bracket with two ItemType 16 markers sharing one Item (the run id): a start and a
  // finish. Two markers = a completed run; only a start = unfinished (not failed). A failed run is
  // one whose finish reports Success:false.
  auditBatchStart(runId, extra = {}) {
    this.audit({
      ItemType_ID: 16,
      Item: runId,
      Success: true,
      ...extra
    })
  }

  auditBatchEnd(runId, { Success = true, ...extra } = {}) {
    this.audit({
      ItemType_ID: 16,
      Item: runId,
      Success,
      ...extra
    })
  }

  // Factory method to create new logger instances
  // eslint-disable-next-line class-methods-use-this
  create(options) {
    const instance = new Kantan(options)
    instance.warnOnConfig()
    return new Proxy(instance, handler)
  }

  // Ensure log directory exists
  createFolder() {
    if (!fs.existsSync(this.logPathWithDate)) {
      fs.mkdirSync(this.logPathWithDate, { recursive: true })
    }
  }

  // Handle circular references (and BigInt, which JSON.stringify throws on) in JSON serialization
  // eslint-disable-next-line class-methods-use-this
  getCircularReplacer() {
    const seen = new WeakSet()
    return (key, value) => {
      if (typeof value === 'bigint') {
        return value.toString()
      }
      if (typeof value === 'object' && value) {
        if (seen.has(value)) {
          return undefined
        }
        seen.add(value)
      }
      return value
    }
  }

  // Format multiple log arguments into a single message string
  setLogMessage(logs) {
    let logText = ''
    logs.forEach(log => {
      const stringifyArgs = this.prettyJSON
        ? [log, this.getCircularReplacer(), 2]
        : [log, this.getCircularReplacer()]
      const startWith = /\n$/.test(logText) ? '' : ' '
      if (typeof log === 'string') {
        logText += `${startWith}${
          this.prettyText ? log : JSON.stringify(...stringifyArgs).replace(/^"|"$/gm, '')
        }`
      } else {
        logText += `${startWith}${log ? JSON.stringify(...stringifyArgs) : 'undefined'}`
      }
    })
    return logText.trim()
  }
}

module.exports = new Proxy(new Kantan(), handler)
