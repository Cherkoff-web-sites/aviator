import type { Booking } from '../types.js'
import { newId } from './store.js'
import { addMinutesToTime } from './helpers.js'

/** Версия формата JSON выгрузки/загрузки записей дашборда. */
export const BOOKINGS_IO_VERSION = 1 as const

export type BookingsExportFile = {
  version: typeof BOOKINGS_IO_VERSION
  kind: 'aviator-bookings'
  exportedAt: string
  bookings: Booking[]
}

const STATUSES = new Set([
  'PENDING_CONFIRMATION',
  'CONFIRMED',
  'IN_PROGRESS',
  'DONE',
  'WAITING',
  'CANCELLED',
  'EXPIRED',
])

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v.trim() : fallback
}

function asBool(v: unknown): boolean {
  return v === true || v === 'true' || v === 1 || v === '1'
}

/** Нормализация одной записи из JSON (импорт). */
export function normalizeImportedBooking(
  raw: unknown,
  opts?: { todayKey?: string; nowIso?: string },
): Booking | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const date = asString(r.date)
  const startTime = asString(r.startTime)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  if (!/^\d{2}:\d{2}$/.test(startTime)) return null

  let simulatorSlug = asString(r.simulatorSlug, 'boeing-737')
  if (simulatorSlug === 'plane' || simulatorSlug === 'boeing') simulatorSlug = 'boeing-737'
  if (simulatorSlug === 'helicopter' || simulatorSlug === 'heli') simulatorSlug = 'mi-2'
  if (simulatorSlug !== 'mi-2' && simulatorSlug !== 'boeing-737') simulatorSlug = 'boeing-737'

  let durationMin = Number(r.durationMin)
  if (!Number.isFinite(durationMin) || durationMin <= 0) durationMin = 30
  durationMin = Math.round(durationMin)

  const endTime = asString(r.endTime) || addMinutesToTime(startTime, durationMin)

  let status = asString(r.status, 'WAITING')
  if (!STATUSES.has(status)) status = 'WAITING'

  const todayKey = opts?.todayKey
  if (todayKey && status !== 'CANCELLED' && status !== 'EXPIRED') {
    if (date < todayKey) status = 'DONE'
    else if (status === 'DONE' && date > todayKey) status = 'WAITING'
  }

  const nowIso = opts?.nowIso ?? new Date().toISOString()
  const id = asString(r.id) || newId()

  return {
    id,
    date,
    startTime,
    endTime,
    durationMin,
    simulatorSlug,
    name: asString(r.name, 'Без имени') || 'Без имени',
    phone: asString(r.phone),
    email: asString(r.email),
    status: status as Booking['status'],
    paid: asBool(r.paid),
    paymentMethod: r.paymentMethod === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
    comment: asString(r.comment),
    isBirthdayPromo: asBool(r.isBirthdayPromo),
    birthdayDate: asString(r.birthdayDate) || undefined,
    certificateNumber: asString(r.certificateNumber) || undefined,
    promoNote: asString(r.promoNote) || undefined,
    holdExpiresAt: asString(r.holdExpiresAt) || undefined,
    otpResendCount: typeof r.otpResendCount === 'number' ? r.otpResendCount : undefined,
    comboGroupId: asString(r.comboGroupId) || undefined,
    pilotUserId: asString(r.pilotUserId) || undefined,
    createdAt: asString(r.createdAt) || nowIso,
    updatedAt: nowIso,
  }
}

export function parseBookingsImportBody(body: unknown): {
  bookings: unknown[]
  mode: 'replace' | 'merge'
} {
  if (Array.isArray(body)) {
    return { bookings: body, mode: 'replace' }
  }
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>
    const list = Array.isArray(o.bookings) ? o.bookings : []
    const mode = o.mode === 'merge' ? 'merge' : 'replace'
    return { bookings: list, mode }
  }
  return { bookings: [], mode: 'replace' }
}

export function buildBookingsExport(bookings: Booking[]): BookingsExportFile {
  return {
    version: BOOKINGS_IO_VERSION,
    kind: 'aviator-bookings',
    exportedAt: new Date().toISOString(),
    bookings: [...bookings].sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.startTime.localeCompare(b.startTime) ||
        a.simulatorSlug.localeCompare(b.simulatorSlug),
    ),
  }
}
