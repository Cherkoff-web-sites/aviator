/** Клуб работает по Москве: все «сегодня / сейчас» считаем в этом поясе. */
export const CLUB_TIME_ZONE = 'Europe/Moscow'

type MoscowParts = {
  year: string
  month: string
  day: string
  hour: string
  minute: string
  second: string
}

function moscowParts(d: Date): MoscowParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: CLUB_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const map: Record<string, string> = {}
  for (const p of fmt.formatToParts(d)) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  let hour = map.hour ?? '00'
  if (hour === '24') hour = '00'
  return {
    year: map.year ?? '1970',
    month: map.month ?? '01',
    day: map.day ?? '01',
    hour,
    minute: map.minute ?? '00',
    second: map.second ?? '00',
  }
}

/** yyyy-MM-dd по Москве. */
export function moscowDateKey(d: Date): string {
  const p = moscowParts(d)
  return `${p.year}-${p.month}-${p.day}`
}

/** Минуты от полуночи по Москве. */
export function moscowMinutes(d: Date): number {
  const p = moscowParts(d)
  return Number(p.hour) * 60 + Number(p.minute)
}

/** HH:mm по Москве. */
export function moscowHm(d: Date): string {
  const p = moscowParts(d)
  return `${p.hour}:${p.minute}`
}

/**
 * Date с локальными Y-M-D, совпадающими с календарным днём Москвы.
 * Нужен календарю/пикеру, которые читают getFullYear/getMonth/getDate.
 */
export function moscowCalendarDate(d: Date = new Date()): Date {
  const key = moscowDateKey(d)
  const [y, m, day] = key.split('-').map(Number)
  return new Date(y, (m ?? 1) - 1, day ?? 1)
}

/** datetime-local для демо-часов: стена Москвы, не браузера. */
export function isoToMoscowInput(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = moscowParts(d)
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

/** Ввод datetime-local трактуем как московское время (UTC+3, без DST). */
export function moscowInputToIso(value: string): string | null {
  const t = value.trim()
  const m = t.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/)
  if (!m) return null
  const d = new Date(`${m[1]}T${m[2]}:00+03:00`)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

export function formatMoscowDateTime(d: Date, withSeconds = false): string {
  return d.toLocaleString('ru-RU', {
    timeZone: CLUB_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' as const } : {}),
  })
}
