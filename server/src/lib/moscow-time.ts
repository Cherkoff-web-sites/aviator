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

/** Сб/Вс по календарю Москвы для ключа yyyy-MM-dd. */
export function isMoscowWeekendDateKey(dateKey: string): boolean {
  const d = new Date(`${dateKey}T12:00:00+03:00`)
  if (Number.isNaN(d.getTime())) return false
  const wd = new Intl.DateTimeFormat('en-US', {
    timeZone: CLUB_TIME_ZONE,
    weekday: 'short',
  }).format(d)
  return wd === 'Sat' || wd === 'Sun'
}

export function addDaysToMoscowDateKey(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T12:00:00+03:00`)
  return moscowDateKey(new Date(d.getTime() + days * 86400000))
}
