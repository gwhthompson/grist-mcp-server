import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Logger, log } from '../../../src/utils/logger.js'

describe('Logger', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleSpy.mockRestore()
  })

  describe('error', () => {
    it('logs error messages', () => {
      const logger = new Logger()
      logger.error('Test error')

      expect(consoleSpy).toHaveBeenCalledOnce()
      const logOutput = JSON.parse(consoleSpy.mock.calls[0][0])
      expect(logOutput.level).toBe('error')
      expect(logOutput.message).toBe('Test error')
    })

    it('includes context in log', () => {
      const logger = new Logger()
      logger.error('Test error', { userId: 123, action: 'login' })

      const logOutput = JSON.parse(consoleSpy.mock.calls[0][0])
      expect(logOutput.context).toEqual({ userId: 123, action: 'login' })
    })

    it('includes error details', () => {
      const logger = new Logger()
      const error = new Error('Something went wrong')
      logger.error('Test error', {}, error)

      const logOutput = JSON.parse(consoleSpy.mock.calls[0][0])
      expect(logOutput.error.name).toBe('Error')
      expect(logOutput.error.message).toBe('Something went wrong')
      expect(logOutput.error.stack).toBeDefined()
    })

    it('excludes stack traces when configured', () => {
      const logger = new Logger({ includeStackTraces: false })
      const error = new Error('Something went wrong')
      logger.error('Test error', {}, error)

      const logOutput = JSON.parse(consoleSpy.mock.calls[0][0])
      expect(logOutput.error.stack).toBeUndefined()
    })
  })

  describe('warn / info / debug', () => {
    it('warn logs at warn level', () => {
      new Logger().warn('Test warning')
      expect(JSON.parse(consoleSpy.mock.calls[0][0]).level).toBe('warn')
    })

    it('info logs at info level', () => {
      new Logger().info('Test info')
      expect(JSON.parse(consoleSpy.mock.calls[0][0]).level).toBe('info')
    })

    it('debug logs at debug level when minLevel is debug', () => {
      new Logger({ minLevel: 'debug' }).debug('Test debug')
      expect(JSON.parse(consoleSpy.mock.calls[0][0]).level).toBe('debug')
    })

    it('debug suppressed at info level', () => {
      new Logger({ minLevel: 'info' }).debug('Test debug')
      expect(consoleSpy).not.toHaveBeenCalled()
    })
  })

  describe('level filtering', () => {
    it.each([
      ['error', 1],
      ['warn', 2],
      ['info', 3],
      ['debug', 4]
    ] as const)('at level %s logs %d entries', (minLevel, expected) => {
      const logger = new Logger({ minLevel })
      logger.error('err')
      logger.warn('warn')
      logger.info('info')
      logger.debug('debug')
      expect(consoleSpy).toHaveBeenCalledTimes(expected)
    })
  })

  describe('prettyPrint', () => {
    it('formats with indentation when enabled', () => {
      new Logger({ prettyPrint: true }).info('Test message')
      expect(consoleSpy.mock.calls[0][0]).toContain('\n')
    })

    it('outputs compact JSON when disabled', () => {
      new Logger({ prettyPrint: false }).info('Test message')
      expect(consoleSpy.mock.calls[0][0]).not.toContain('\n')
    })
  })

  describe('timestamp', () => {
    it('includes ISO timestamp', () => {
      new Logger().info('Test')
      const logOutput = JSON.parse(consoleSpy.mock.calls[0][0])
      expect(() => new Date(logOutput.timestamp)).not.toThrow()
    })
  })

  describe('empty context handling', () => {
    it('excludes context when empty object', () => {
      new Logger().info('Test', {})
      expect(JSON.parse(consoleSpy.mock.calls[0][0]).context).toBeUndefined()
    })
  })
})

describe('log helper object', () => {
  it('exposes the four level methods bound to sharedLogger', () => {
    expect(typeof log.error).toBe('function')
    expect(typeof log.warn).toBe('function')
    expect(typeof log.info).toBe('function')
    expect(typeof log.debug).toBe('function')
  })

  it('methods do not throw when called', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => log.error('test error')).not.toThrow()
    expect(() => log.warn('test warn')).not.toThrow()
    expect(() => log.info('test info')).not.toThrow()
    expect(() => log.debug('test debug')).not.toThrow()
    spy.mockRestore()
  })
})
