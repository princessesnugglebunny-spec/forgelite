import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { shouldTrigger, createDebouncer } from './run.js'

describe('watch', () => {
  it('ignores noise and heavy dirs, triggers on source changes', () => {
    expect(shouldTrigger('src/agent/loop.ts')).toBe(true)
    expect(shouldTrigger('README.md')).toBe(true)
    expect(shouldTrigger('.git/index')).toBe(false)
    expect(shouldTrigger('node_modules/x/index.js')).toBe(false)
    expect(shouldTrigger('dist/cli.js')).toBe(false)
    expect(shouldTrigger('.forgelite/evidence.jsonl')).toBe(false)
    expect(shouldTrigger('debug.log')).toBe(false)
  })

  describe('debouncer', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('collapses a burst into one call', () => {
      const fn = vi.fn()
      const d = createDebouncer(fn, 400)
      d.schedule(); d.schedule(); d.schedule()
      expect(d.pending()).toBe(true)
      vi.advanceTimersByTime(399)
      expect(fn).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(fn).toHaveBeenCalledTimes(1)
      expect(d.pending()).toBe(false)
    })

    it('flush runs immediately and cancels the timer', () => {
      const fn = vi.fn()
      const d = createDebouncer(fn, 400)
      d.schedule()
      d.flush()
      expect(fn).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1000)
      expect(fn).toHaveBeenCalledTimes(1)
      d.flush() // nothing pending → no-op
      expect(fn).toHaveBeenCalledTimes(1)
    })
  })
})
