# Kantan Logger

A simple but hopefully versatile logger.  
Kantan Logger creates a log directory. In that directory Kantan Logger creates a directory with the date *(MM-DD-YY)*. Log files are then titled with a time stamp *(HH.MM.SS.MMM)* from when they were created.

## Installing

Install via pnpm
```
pnpm i kantan-logger
```


## Getting Started
```js
// node/common.js style 
const kantan = require('kantan-logger')
```

## Usage

```
kantan.log(obj1 [, obj2, ..., objN])
```

__obj1 ... objN__ - A list of JavaScript objects to write to the log file. The string representations of these objects are appended together in the order listed and written.

To start a new instance of the logger or a new file to write:
```
kantan.create(obj1)
```
__obj1__ - Object with the optional properties; *title*, *location* and *directory*.

### Options

Option | Default | Notes
--- | --- | ---
title | '' | *Prepends the title to the log file name*
location | '' | *Relative to the directory from which your main file is run*
directory | 'logs' | *Name of the logs directory*
logLevels | ['success', 'verbose', 'info', 'warning', 'error'] | *Names of the log levels you require*
logLevelWebhooks | {} | *Object where the property is the log level to trigger a webhook, and the value is the URL to post to*
useTimeInTitle | true | *Include a time stamp in the log file name*
useDateDirectories | true | *Separate log files into date‑based subdirectories*
daysTillDelete | 7 | *Number of days of logs to keep before deletion. Old logs are removed when a logger is created, at most once an hour per log folder (every time when set to 0)*
prettyJSON | true | *Indents objects written in text (.log) lines. JSON (.jsonl) lines are always one line each, as the format requires*
prettyText | true | *Formats text output without extra string literal quotes*
echoToConsole | false | *Echoes logs to the console*
useJSON | true | *Writes each log entry as a full JSON object in a newline‑delimited JSON file (extension: .jsonl). Defaults true so log ingesters that read only `*.jsonl` pick the logs up; set false only for local logs (.log) that are not ingested.*
showMemoryUsage | false | *Adds the process's resident memory in MB to each level entry: `(12.34 MB)` in text lines, a `memoryMB` field in JSON lines*
validateConfig | true | *Warns (never throws) when options would mis-file logs in a log ingester — useJSON:false (not ingested), a dated run with the date mid-filename (filed as a rolling log), or a continuous log with no `[env]` tag. Set false to silence.*
minLevel | null | *Lowest level to write, by its position in `logLevels`: `'warning'` writes warning and error and skips success, verbose and info. `log()` and `audit()` always write. A skipped level still sends its webhook.*
asyncWrites | false | *Writes lines on a later tick, batched per file, instead of one blocking write per line. See [Asynchronous writes](#asynchronous-writes).*
webhookRetries | 0 | *Times to retry a failed webhook after 1 s, 2 s, 4 s, … Only network errors, 429 and 5xx responses are retried.*

### JSON Output

When the `useJSON` option is set to `true`, each log entry is output using `JSON.stringify` as a single line (`prettyJSON` does not apply). The log file is created with a `.jsonl` extension and consists of individual, newline‑separated JSON objects. This format is suitable for processing with tools that support JSON lines.

### Asynchronous writes

By default every line is written before the log call returns, which blocks the event loop briefly on each line. For busy services, set `asyncWrites: true`: lines are collected and written on a later tick, one write per file per batch.

Lines still waiting when the process exits, through `process.exit()` or an uncaught error, are written on the way out. A write already in progress at that moment can be lost, so await `flush()` before exiting on purpose:

```js
const logger = kantan.create({ title: 'Sync job [production]', asyncWrites: true })
logger.info('done')
// every line logged so far is in its file once flush() resolves
logger.flush().then(() => process.exit(0))
```

`flush()` also works without `asyncWrites`; it resolves at once.

### Audit records

Audit records are the structured lines a log ingester keys object search and health on. Use `audit()` instead of hand-writing the fields:

```js
kantan.audit({ Success: true, Item: 'SO-12345', ItemType_ID: 4, App_ID: 'my-app' })
```

Required: `Success`, `Item` (the object id), `ItemType_ID`. `App_ID` is required for Node-RED apps. The fields land at the top level of the JSONL line (where the reader reads them); extra fields pass through. Missing fields warn (never throw). Batch runs bracket with two `ItemType 16` markers sharing one run id:

```js
kantan.auditBatchStart(runId)
// ... per item: kantan.audit({ Success, Item, ItemType_ID }) ...
kantan.auditBatchEnd(runId, { Success: true })
```

Two markers = a completed run; only a start = unfinished (not failed). A failed run is one whose finish reports `Success: false`.

### Use Case

For example: You have an application that continuously listens for POST requests. For each post, a new log instance is created:

```js
// server related requires and setup
const express = require('express')
const kantan = require('kantan-logger')

const port = process.env.PORT || 3001
const app = express()

app.use(express.urlencoded({ extended: false }))
app.use(express.json())

// Start listening on port
app.listen(port, () => {
  console.log(`port up on ${port}`)
})

// Listen for POST requests
app.post('/', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' })
  res.end('Thanks')

  // Create a new instance of kantan for this post.
  // The title is prefixed with the req.body.ticketId.
  const logger = kantan.create({
    title: req.body.ticketId,
    logLevels: ['ichi', 'ni', 'san', 'shi', 'go'],
    logLevelWebhooks: {
      ichi: 'http://localhost:3000/ichi-data-goes-here'
    }
  })

  // Calling with a log level.
  logger.ichi({
    info: 'when pushing a webhook the first argument must be an object',
    moreInfo: 'it can contain any additional parameters you would like to post',
    andMoreInfo: 'the current log level and message will also be posted as *level* & *message*'
  }, 'log messages here', 'and another', ['arrays', 'and', 'objects', 'are', 'also', 'ok'])

  // Additional log output.
  logger.log('information logged here')
})
```

## Authors

* **Matt Shostak** - *Initial work* - [Github](https://github.com/shatmostak)
* **Will Shostak** - *Initial work* - [Github](https://github.com/wshostak)

See also the list of [contributors](https://github.com/shatmostak/kantan-logger/contributors) who participated in this project.

## License

This project is licensed under the ISC License.