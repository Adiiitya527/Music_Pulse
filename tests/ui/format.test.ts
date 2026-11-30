import { describe, expect, it } from 'vitest'
import { formatTime } from '../../src/ui/debug.ts'

describe('formatTime', () => {
  it('never shows 60 seconds', () => {
    expect(formatTime(59.99)).toBe('1:00')
    expect(formatTime(119.6)).toBe('2:00')
    expect(formatTime(59.96, 0.05)).toBe('0:59.96')
  })
  it('formats minutes, seconds and decimals', () => {
    expect(formatTime(0)).toBe('0:00')
    expect(formatTime(75.4)).toBe('1:15')
    expect(formatTime(75.44, 0.5)).toBe('1:15.4')
  })
})
