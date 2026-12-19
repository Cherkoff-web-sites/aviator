import { addDays, addMinutes, getDay, parseISO } from 'date-fns'
import { moscowDateKey } from './moscow-time.js'

export function toDateKey(d: Date | string) {
  if (typeof d === 'string') {
    const m = d.match(/^(\d{4}-\d{2}-\d{2})/)
    if (m) return m[1]
    return moscowDateKey(parseISO(d))
  }
  return moscowDateKey(d)
}

export function isWeekend(d: Date) {
  const day = getDay(d)
  return day === 0 || day === 6
}

export function addMinutesToTime(time: string, minutes: number) {
  const [h, m] = time.split(':').map(Number)
  const total = h * 60 + m + minutes
  const nh = Math.floor(total / 60) % 24
  const nm = total % 60
  return `${String(nh).padStart(2, '0')}:${String(nm).padStart(2, '0')}`
}

export function bookingHoldExpiresAt() {
  return addMinutes(new Date(), 2)
}

export function bookingConfirmCodeExpiresAt() {
  return addMinutes(new Date(), 10)
}

export function authCodeExpiresAt(minutes = 10) {
  return addMinutes(new Date(), minutes)
}

export function defaultCertificateValidTo(from: Date) {
  return addDays(from, 90)
}
