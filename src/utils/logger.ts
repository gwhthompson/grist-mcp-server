// Structured stderr logger. Use `log.x` as the public API.

import { getEnv } from './runtime.js'

export type LogLevel = 'error' | 'warn' | 'info' | 'debug'

export interface LogEntry {
  timestamp: string
  level: LogLevel
  message: string
  context?: Record<string, unknown>
  error?: { name: string; message: string; stack?: string }
}

export interface LoggerConfig {
  minLevel: LogLevel
  includeStackTraces: boolean
  prettyPrint: boolean
}

const LEVEL_PRIORITY: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 }

export class Logger {
  private readonly config: LoggerConfig

  constructor(config: Partial<LoggerConfig> = {}) {
    this.config = {
      minLevel: config.minLevel ?? 'info',
      includeStackTraces: config.includeStackTraces ?? true,
      prettyPrint: config.prettyPrint ?? false
    }
  }

  error = (message: string, context?: Record<string, unknown>, error?: Error): void =>
    this.write('error', message, context, error)
  warn = (message: string, context?: Record<string, unknown>, error?: Error): void =>
    this.write('warn', message, context, error)
  info = (message: string, context?: Record<string, unknown>): void =>
    this.write('info', message, context)
  debug = (message: string, context?: Record<string, unknown>, error?: Error): void =>
    this.write('debug', message, context, error)

  private write(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>,
    error?: Error
  ): void {
    if (LEVEL_PRIORITY[level] > LEVEL_PRIORITY[this.config.minLevel]) return

    const entry: LogEntry = { timestamp: new Date().toISOString(), level, message }
    if (context && Object.keys(context).length > 0) entry.context = context
    if (error) {
      entry.error = { name: error.name, message: error.message }
      if (this.config.includeStackTraces && error.stack) entry.error.stack = error.stack
    }

    const output = this.config.prettyPrint ? JSON.stringify(entry, null, 2) : JSON.stringify(entry)
    // biome-ignore lint/suspicious/noConsole: Logger intentionally outputs to stderr
    console.error(output)
  }
}

function pickLevel(): LogLevel {
  if (getEnv('GRIST_MCP_DEBUG_MODE') === 'true') return 'debug'
  const raw = getEnv('GRIST_MCP_LOG_LEVEL')?.toLowerCase()
  if (raw === 'error' || raw === 'warn' || raw === 'info' || raw === 'debug') return raw
  return getEnv('NODE_ENV') === 'development' ? 'debug' : 'info'
}

export const sharedLogger = new Logger({
  minLevel: pickLevel(),
  includeStackTraces: true,
  prettyPrint:
    getEnv('GRIST_MCP_DEBUG_MODE') === 'true' || getEnv('GRIST_MCP_LOG_PRETTY') === 'true'
})

export const log = {
  error: sharedLogger.error,
  warn: sharedLogger.warn,
  info: sharedLogger.info,
  debug: sharedLogger.debug
}
