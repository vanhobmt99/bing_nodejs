import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { exitWithUsage, getDirname, getProjectRoot, loadEnvFile, log } from '../lib/commandUtils.js'
import { formatLogLine, writeConsoleLog } from '../lib/logging.cjs'

const MAX_RETAINED_RUN_LOGS = 14

const __dirname = getDirname(import.meta.url)
const projectRoot = getProjectRoot(__dirname)

function printHelp() {
    console.log(`
Microsoft Rewards tracked CLI runner

Usage:
  npm run start:tracked [-- -dev]

Options:
  -dev          Enable verbose development logging in the bot child process.
  --help, -h    Show this help message.

Runs the Rewards bot through ProcessManager so standalone CLI / .bat runs
persist summaries to config/run-history.json, search diagnostics to
diagnostics/search/events.jsonl, and plain-text logs to diagnostics/runs/.
`)
}

function parseCliArgs(rawArgs) {
    const botArgs = []
    for (const arg of rawArgs) {
        if (arg === '--help' || arg === '-h') {
            printHelp()
            process.exit(0)
        }
        if (arg === '-dev') {
            botArgs.push(arg)
            continue
        }
        exitWithUsage(`Unknown argument: ${arg}`, printHelp, log)
    }
    return botArgs
}

function createRunLogWriter(runsDir) {
    fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 })
    try {
        fs.chmodSync(runsDir, 0o700)
    } catch {
        // Windows filesystems ignore POSIX mode bits.
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const logFile = path.join(runsDir, `run-${stamp}-${process.pid}.log`)
    fs.writeFileSync(logFile, '', { mode: 0o600 })

    try {
        const existing = fs
            .readdirSync(runsDir, { withFileTypes: true })
            .filter(entry => entry.isFile() && /^run-.*\.log$/.test(entry.name))
            .map(entry => entry.name)
            .sort()
        while (existing.length > MAX_RETAINED_RUN_LOGS) {
            const oldest = existing.shift()
            if (oldest) fs.rmSync(path.join(runsDir, oldest), { force: true })
        }
    } catch {
        // Non-fatal cleanup failure.
    }

    let warned = false
    return {
        logFile,
        append(line) {
            try {
                fs.appendFileSync(logFile, line + '\n', { mode: 0o600 })
            } catch (error) {
                if (!warned) {
                    warned = true
                    log(
                        'WARN',
                        `Could not write run log file: ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }
        }
    }
}

async function main() {
    const botArgs = parseCliArgs(process.argv.slice(2))
    const cwd = process.env.REWARDS_PROJECT_ROOT ? path.resolve(process.env.REWARDS_PROJECT_ROOT) : projectRoot
    const entryScript = process.env.REWARDS_MANAGED_ENTRY
        ? path.resolve(cwd, process.env.REWARDS_MANAGED_ENTRY)
        : path.join(cwd, 'dist', 'index.js')
    const managerModulePath = path.join(projectRoot, 'dist', 'control-api', 'processManager.js')

    if (!fs.existsSync(entryScript) || !fs.existsSync(managerModulePath)) {
        log('ERROR', 'Compiled dist files are missing. Run "npm run build" before "npm run start:tracked".')
        process.exitCode = 1
        return
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
    const { ProcessManager } = await import(pathToFileURL(managerModulePath).href)
    const runsDir = path.join(cwd, 'diagnostics', 'runs')
    const runLog = createRunLogWriter(runsDir)

    const settings = { API_RUN_HISTORY: process.env.API_RUN_HISTORY }
    if (settings.API_RUN_HISTORY === undefined && cwd === process.cwd()) loadEnvFile(cwd, settings)
    const historySize = Number(settings.API_RUN_HISTORY)
    const manager = new ProcessManager({
        command: process.execPath,
        args: [entryScript],
        cwd,
        inheritStdin: true,
        historySize: Number.isSafeInteger(historySize) && historySize > 0 ? historySize : undefined,
        name: pkg.name,
        version: pkg.version
    })

    manager.on('log', entry => {
        const line = entry.parsed ? formatLogLine(entry) : entry.raw
        const isControllerAlert = entry.source === 'controller' && (entry.level === 'warn' || entry.level === 'error')
        const showOnConsole = (entry.source !== 'controller' && entry.consoleAllowed !== false) || isControllerAlert

        if (showOnConsole) {
            writeConsoleLog(entry.level, line, entry.color)
            runLog.append(line)
        } else if (entry.source === 'controller') {
            runLog.append(line)
        }
    })

    let sigintCount = 0
    const handleSignal = signal => {
        sigintCount += 1
        if (manager.state === 'idle') return
        if (sigintCount === 1) {
            log('WARN', `Received ${signal}; stopping active run gracefully...`)
            void manager.stop({ force: false }).catch(() => {})
        } else {
            log('WARN', `Received ${signal} again; force-stopping active run...`)
            void manager.stop({ force: true }).catch(() => {})
        }
    }
    process.on('SIGINT', handleSignal)
    process.on('SIGTERM', handleSignal)

    try {
        const exitPromise = new Promise(resolve => manager.once('exit', resolve))
        manager.start({ args: botArgs })
        const lastExit = await exitPromise
        const status = lastExit?.status ?? 'unknown'
        const historyRel = path.relative(cwd, path.join(cwd, 'config', 'run-history.json'))
        const logRel = path.relative(cwd, runLog.logFile)
        log(
            status === 'completed' ? 'INFO' : 'WARN',
            `Tracked run finished (${status}) | history=${historyRel} | log=${logRel}`
        )
        process.exitCode = lastExit?.executionComplete && !manager.historyWriteFailed ? 0 : lastExit?.code || 1
    } finally {
        process.off('SIGINT', handleSignal)
        process.off('SIGTERM', handleSignal)
    }
}

main().catch(error => {
    log('ERROR', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
})
