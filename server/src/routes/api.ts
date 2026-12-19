import { Router, type Request, type Response, type NextFunction } from 'express'
import { format, isValid, parseISO } from 'date-fns'
import { formatDisplayDate } from '../lib/display-date.js'
import {
  readStore,
  updateStore,
  newId,
  fillDemoData,
  clearDemoData,
  clearAllOperationalData,
} from '../lib/store.js'
import { getDocument } from '../lib/documents.js'
import { normalizeSiteImages } from '../lib/site-images.js'
import { saveDataUrlUpload } from '../lib/uploads.js'
import { clockPayload, getStoreNow, getStoreNowIso } from '../lib/clock.js'
import {
  addMinutesToTime,
  buildCalendarDays,
  calendarRangeForRole,
  autoCompletePastBookings,
  ensureStaffShift,
  filterBookingsForRole,
  generateCode,
  getDayStatus,
  localDateKey,
  toDateKey,
} from '../lib/helpers.js'
import { defaultCertificateValidTo } from '../lib/dates.js'
import { pushLog } from '../lib/app-log.js'
import { emitAdmin, emitAll } from '../lib/socket.js'
import {
  buildBookingsExport,
  normalizeImportedBooking,
  parseBookingsImportBody,
} from '../lib/bookings-io.js'
import {
  pushNotification,
  notificationsForUser,
  isNotificationVisible,
  notifHref,
} from '../lib/notifications.js'
import {
  formatMaintenanceLabel,
  isDateFullyClosed,
  isSlotBlockedByMaintenance,
  listMaintenance,
  normalizeMaintenance,
} from '../lib/maintenance.js'
import {
  ARCHIVE_SECTION_META,
  canViewArchiveSection,
  clearArchiveEntity,
  listArchiveForRole,
  pushArchive,
  purgeExpiredArchive,
  type ArchiveSectionKey,
} from '../lib/archive.js'
import type {
  Booking,
  CalendarDayStatus,
  Certificate,
  CertificateDesign,
  MaintenanceEntry,
  StaffShift,
  User,
  UserRole,
  WaitingEntry,
  WorkHourEntry,
  PriceRow,
  Promo,
} from '../types.js'
import {
  allocateNextCertificateNumber,
  defaultDesignKey,
  designByKey,
  designsForSimulator,
  isCertificateNumberTaken,
  normalizeCertificateDesigns,
  normalizeCertificateNumber,
} from '../lib/certificate-designs.js'
import {
  isPromoUsableOnDate,
  promoAppliesToSimulator,
  promoByType,
  promoNoteLabel,
} from '../lib/promos.js'

function storeDesigns(store: { certificateDesigns?: CertificateDesign[] }) {
  return normalizeCertificateDesigns(store.certificateDesigns)
}

function defaultDesignColor(
  store: { certificateDesigns?: CertificateDesign[] },
  simulatorSlug: string,
  preferred?: string,
  durationMin?: number,
) {
  return defaultDesignKey(storeDesigns(store), simulatorSlug, preferred, durationMin)
}

function nextCertificateNumber(
  store: {
    certificateDesigns?: CertificateDesign[]
    certificates?: { number: string }[]
    counters: { certificate: number }
  },
  designColor: string,
): string {
  const design = designByKey(storeDesigns(store), designColor)
  return allocateNextCertificateNumber(
    store.certificates ?? [],
    design,
    store.counters.certificate,
  )
}

function timeToMins(t: string): number {
  const [h, m] = t.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

/** Пересечение слотов с паузой gapMin после каждого полёта. */
function intervalsOverlap(
  aStart: string,
  aDur: number,
  bStart: string,
  bDur: number,
  gapMin = 0,
): boolean {
  const a0 = timeToMins(aStart)
  const a1 = a0 + aDur
  const b0 = timeToMins(bStart)
  const b1 = b0 + (bDur || 0)
  return a0 < b1 + gapMin && b0 < a1 + gapMin
}

/** Холд / код подтверждения email с сайта — 5 минут. */
const EMAIL_HOLD_MS = 5 * 60_000

function bookingGapMin(store: { settings?: { bookingGapMin?: number } }) {
  const g = store.settings?.bookingGapMin
  return typeof g === 'number' && g >= 0 ? g : 15
}

function isBookingOccupyingSlot(b: Booking, nowIso: string): boolean {
  if (b.status === 'CANCELLED' || b.status === 'EXPIRED') return false
  if (b.status === 'PENDING_CONFIRMATION' && b.holdExpiresAt && b.holdExpiresAt < nowIso) {
    return false
  }
  return true
}

function expireCertificatesInStore(s: {
  certificates: Certificate[]
  certificateDesigns?: CertificateDesign[]
  settings?: { demoNowIso?: string | null; demoNowSetAtIso?: string | null }
}) {
  // «Сегодня» = эффективные часы store (демо-дата), не wall-clock сервера.
  const now = getStoreNow(s as Parameters<typeof getStoreNow>[0])
  const today = localDateKey(now)
  const nowIso = now.toISOString()
  for (const c of s.certificates) {
    c.paymentStatus = 'PAID'
    c.designColor = defaultDesignColor(s, c.simulatorSlug, c.designColor, c.durationMin)
    if (
      c.status === 'PENDING_CONFIRMATION' &&
      c.holdExpiresAt &&
      c.holdExpiresAt < nowIso
    ) {
      c.status = 'EXPIRED'
      c.holdExpiresAt = undefined
      continue
    }
    if (
      (c.status === 'ACTIVE' || c.status === 'PARTIAL') &&
      c.validTo < today
    ) {
      c.status = 'EXPIRED'
    }
  }
}

export type SessionUser = {
  role: UserRole
  userId: string
}

declare global {
  namespace Express {
    interface Request {
      session?: SessionUser
    }
  }
}

function sessionMiddleware(req: Request, res: Response, next: NextFunction) {
  const role = req.headers['x-role'] as UserRole | undefined
  const userId = req.headers['x-user-id'] as string | undefined
  if (!role || !userId) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const store = readStore()
  const user = store.users.find((u) => u.id === userId && u.role === role)
  if (!user || !user.isActive) {
    res.status(401).json({ error: user && !user.isActive ? 'ACCOUNT_INACTIVE' : 'Unauthorized' })
    return
  }
  req.session = { role, userId }
  next()
}

function requireRoles(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.session || !roles.includes(req.session.role)) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }
    next()
  }
}

function hideFromPilots(req: Request, res: Response, next: NextFunction) {
  if (req.session?.role === 'PILOT') {
    res.status(403).json({ error: 'Forbidden' })
    return
  }
  next()
}

function broadcast() {
  // Один раз всем (в т.ч. админке). Раньше emitAdmin+emitAll давали админу дубль события.
  const payload = { at: new Date().toISOString() }
  emitAll('store:updated', payload)
}

function archiveActor(req: Request) {
  const store = readStore()
  const u = store.users.find((x) => x.id === req.session?.userId)
  return { deletedByUserId: u?.id, deletedByName: u?.fullName }
}

function parseArchiveSection(
  raw: unknown,
  fallback: ArchiveSectionKey,
): ArchiveSectionKey {
  const v = String(raw ?? '')
  if (v && v in ARCHIVE_SECTION_META) return v as ArchiveSectionKey
  return fallback
}

export const apiRouter = Router()

// --- Public ---
apiRouter.get('/health', (_req, res) => res.json({ ok: true }))

apiRouter.get('/public/calendar', (_req, res) => {
  const store = readStore()
  const from = new Date(`${localDateKey(getStoreNow(store))}T12:00:00+03:00`)
  const months = store.settings.bookingWindowMonths ?? 12
  const to = addMonthsSafe(from, months)
  const fromKey = toDateKey(from)
  const toKey = toDateKey(to)
  const days = buildCalendarDays(store, from, to).map((d) => ({
    ...d,
    /** Выходной / скидочный день (бронь доступна) */
    discountDay: d.status === 'HOLIDAY',
    /** День полностью закрыт на сайте (ТО на все тренажёры или BLOCKED) */
    fullyClosed: isDateFullyClosed(store, d.date),
  }))
  const maintenance = listMaintenance(store).filter((m) => m.date >= fromKey && m.date <= toKey)
  res.json({ days, maintenance, bookingWindowMonths: months })
})

apiRouter.get('/public/certificates/validate', (req, res) => {
  const number = String(req.query.number ?? '').trim()
  if (!number) return res.status(400).json({ valid: false })
  const store = readStore()
  const norm = number.replace(/\s/g, '')
  const cert = store.certificates.find((c) => {
    const cn = c.number.replace(/\s/g, '')
    return cn === norm || cn === `№${norm.replace(/^№/, '')}` || cn.replace(/^№/, '') === norm.replace(/^№/, '')
  })
  if (!cert || cert.status !== 'ACTIVE') return res.json({ valid: false })
  const today = localDateKey(getStoreNow(store))
  if (cert.validFrom > today || cert.validTo < today) {
    return res.json({ valid: false, reason: 'EXPIRED' })
  }
  res.json({
    valid: true,
    simulatorSlug: cert.simulatorSlug,
    durationMin: cert.durationMin,
    number: cert.number,
    validFrom: cert.validFrom,
    validTo: cert.validTo,
    designColor: cert.designColor,
  })
})

/** Занятые интервалы на дату/тренажёр — для проверки наложений при брони. */
apiRouter.get('/public/availability', (req, res) => {
  const date = String(req.query.date ?? '').trim()
  const simulatorSlug = String(req.query.simulatorSlug ?? '').trim()
  if (!date || !simulatorSlug) {
    return res.status(400).json({ error: 'date and simulatorSlug required' })
  }
  const nowIso = new Date().toISOString()
  const store = readStore()
  const busy = store.bookings
    .filter(
      (b) =>
        b.date === date &&
        b.simulatorSlug === simulatorSlug &&
        isBookingOccupyingSlot(b, nowIso),
    )
    .map((b) => ({
      startTime: b.startTime,
      endTime: b.endTime,
      durationMin: b.durationMin,
    }))
  const gapMin = bookingGapMin(store)
  res.json({ busy, gapMin })
})

apiRouter.get('/public/settings', (_req, res) => {
  const s = readStore()
  res.json({
    bookingWindowMonths: s.settings.bookingWindowMonths ?? 12,
    bookingGapMin: bookingGapMin(s),
    footerSocialLinks: s.settings.footerSocialLinks ?? {},
  })
})

/** Эффективные часы сервера (с учётом демо) — для сайта и админки. */
apiRouter.get('/public/clock', (_req, res) => {
  res.json(clockPayload(readStore()))
})

/** Списки длительностей/тренажёров для форм брони и сертификатов. */
apiRouter.get('/public/option-lists', (_req, res) => {
  const lists = readStore().optionLists ?? {}
  res.json({
    duration: lists.duration ?? [],
    simulator: lists.simulator ?? [],
    cert_duration: lists.cert_duration ?? lists.duration ?? [],
    cert_simulator: lists.cert_simulator ?? lists.simulator ?? [],
  })
})

apiRouter.get('/public/documents', (_req, res) => {
  res.json(
    readStore().documents.map(({ key, title }) => ({ key, title })),
  )
})

apiRouter.get('/public/documents/:key', (req, res) => {
  const key = String(req.params.key)
  const doc = getDocument(readStore().documents, key)
  if (!doc) {
    res.status(404).json({ error: 'Document not found' })
    return
  }
  res.json(doc)
})

apiRouter.get('/public/prices/flights', (_req, res) => {
  res.json(readStore().flightPrices)
})

apiRouter.get('/public/prices/certificates', (_req, res) => {
  res.json(readStore().certPrices)
})

apiRouter.get('/public/promos', (_req, res) => {
  // Все акции: сайт сам решает, доступна ли кнопка (срок / active).
  res.json(readStore().promos)
})

apiRouter.get('/public/contacts', (_req, res) => {
  res.json(readStore().contacts)
})

apiRouter.get('/public/site-images', (_req, res) => {
  res.json(readStore().siteImages)
})

apiRouter.post('/public/feedback', async (req, res) => {
  const name = String(req.body?.name ?? '').trim()
  const phone = String(req.body?.phone ?? '').trim()
  const message = String(req.body?.message ?? '').trim().slice(0, 500)
  const digits = phone.replace(/\D/g, '')
  if (name.length < 2 || digits.length < 9 || digits.length > 15) {
    res.status(400).json({ error: 'Укажите корректные имя и телефон' })
    return
  }
  const entry = {
    id: newId(),
    name,
    phone,
    message,
    createdAt: new Date().toISOString(),
    readBy: {} as Record<string, string>,
  }
  await updateStore((s) => {
    if (!Array.isArray(s.feedbackRequests)) s.feedbackRequests = []
    s.feedbackRequests.unshift(entry)
    pushNotification(s, {
      kind: 'feedback',
      title: 'Новая заявка обратной связи',
      body: `${name}, ${phone}${message ? ` — ${message.slice(0, 80)}` : ''}`,
      href: notifHref('/admin/feedback', entry.id),
      meta: { feedbackId: entry.id },
    })
    pushLog(s, {
      message: `Обратная связь: ${name}, ${phone}`,
      context: 'feedback',
      meta: { feedbackId: entry.id },
    })
  })
  emitAdmin('feedback:created', entry)
  broadcast()
  res.status(201).json({ ok: true, id: entry.id })
})

apiRouter.post('/public/bookings', async (req, res) => {
  const body = req.body
  if (body.simulatorSlug === 'mi-2' && Number(body.durationMin) > 60) {
    res.status(400).json({ error: 'Для Ми-2 максимальная длительность — 60 минут' })
    return
  }
  const storeForPromo = readStore()
  const todayKey = toDateKey(getStoreNow(storeForPromo))
  const birthdayPromo = promoByType(storeForPromo.promos, 'BIRTHDAY')
  const happyPromo = promoByType(storeForPromo.promos, 'HAPPY_HOURS')
  const simSlug = String(body.simulatorSlug ?? 'boeing-737')

  if (body.isBirthdayPromo) {
    if (!isPromoUsableOnDate(birthdayPromo, todayKey)) {
      res.status(400).json({
        error: 'Акция «День рождения» сейчас недоступна (срок или отключена).',
        code: 'PROMO_INACTIVE',
      })
      return
    }
    if (!promoAppliesToSimulator(birthdayPromo, simSlug)) {
      res.status(400).json({
        error: 'Скидка на день рождения не действует для выбранного тренажёра.',
        code: 'PROMO_PRODUCT',
      })
      return
    }
  }
  if (body.isHappyHoursPromo) {
    if (!isPromoUsableOnDate(happyPromo, todayKey)) {
      res.status(400).json({
        error: 'Акция «Счастливые часы» сейчас недоступна (срок или отключена).',
        code: 'PROMO_INACTIVE',
      })
      return
    }
    if (!promoAppliesToSimulator(happyPromo, simSlug)) {
      res.status(400).json({
        error: '«Счастливые часы» не действуют для выбранного тренажёра.',
        code: 'PROMO_PRODUCT',
      })
      return
    }
  }

  const holdExpiresAt = new Date(Date.now() + EMAIL_HOLD_MS).toISOString()
  const code = generateCode(6)
  const endTime = addMinutesToTime(body.startTime, body.durationMin)
  const notes: string[] = []
  if (body.isBirthdayPromo && birthdayPromo) notes.push(promoNoteLabel(birthdayPromo))
  if (body.isHappyHoursPromo && happyPromo) notes.push(promoNoteLabel(happyPromo))
  if (body.certificateNumber) {
    notes.push(`EB-${String(body.simulatorSlug).toUpperCase()}-${body.certificateNumber}`)
  }
  const promoNote = notes.length ? notes.join(', ') : undefined

  let comment = String(body.comment ?? '')
  if (body.isHappyHoursPromo && !comment.includes('«Счастливые часы»')) {
    comment = comment.trim()
      ? `«Счастливые часы». ${comment.trim()}`
      : '«Счастливые часы»'
  }

  const booking: Booking = {
    id: newId(),
    date: body.date,
    startTime: body.startTime,
    endTime,
    durationMin: body.durationMin,
    simulatorSlug: body.simulatorSlug,
    name: body.name,
    phone: body.phone,
    email: body.email,
    status: 'PENDING_CONFIRMATION',
    paid: false,
    paymentMethod: body.paymentMethod === 'OFFLINE' ? 'OFFLINE' : 'ONLINE',
    comment,
    isBirthdayPromo: !!body.isBirthdayPromo,
    birthdayDate: body.birthdayDate,
    certificateNumber: body.certificateNumber,
    promoNote,
    holdExpiresAt,
    otpResendCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }

  const storeCheck = readStore()
  if (
    isSlotBlockedByMaintenance(
      storeCheck,
      booking.date,
      booking.startTime,
      booking.durationMin,
      booking.simulatorSlug,
    )
  ) {
    res.status(400).json({ error: 'Выбранные дата/время недоступны (ТО или закрытый день)' })
    return
  }
  const nowIso = new Date().toISOString()
  const gapMin = bookingGapMin(storeCheck)
  const dayStatus = getDayStatus(storeCheck, booking.date)
  if (dayStatus === 'BLOCKED') {
    res.status(400).json({
      error: 'Эта дата заблокирована (ТО). Выберите другой день.',
      code: 'DATE_BLOCKED',
    })
    return
  }
  if (dayStatus === 'HOLIDAY' && body.isHappyHoursPromo) {
    res.status(400).json({
      error: 'Счастливые часы не действуют в выходные и праздники.',
      code: 'DATE_HOLIDAY',
    })
    return
  }
  const overlap = storeCheck.bookings.some(
    (b) =>
      b.date === booking.date &&
      b.simulatorSlug === booking.simulatorSlug &&
      isBookingOccupyingSlot(b, nowIso) &&
      intervalsOverlap(
        booking.startTime,
        booking.durationMin,
        b.startTime,
        b.durationMin,
        gapMin,
      ),
  )
  if (overlap) {
    res.status(409).json({
      error: `Это время уже занято (нужен интервал ${gapMin} мин между полётами). Выберите другое время.`,
      code: 'SLOT_TAKEN',
    })
    return
  }

  await updateStore((s) => {
    s.bookings.push(booking)
    s.pendingCodes.push({
      bookingId: booking.id,
      code,
      expiresAt: holdExpiresAt,
      sentAt: new Date().toISOString(),
    })
    const simLabel = booking.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
    pushNotification(s, {
      kind: 'booking',
      title: 'Новая бронь с сайта',
      body: `${booking.name} · ${formatDisplayDate(booking.date)} ${booking.startTime} · ${simLabel} · ${booking.durationMin} мин`,
      href: notifHref('/admin', booking.id, { date: booking.date }),
      meta: { bookingId: booking.id, date: booking.date },
    })
    pushLog(s, {
      message: `Бронь с сайта: ${booking.name} · ${formatDisplayDate(booking.date)} ${booking.startTime}`,
      context: 'booking',
      meta: { bookingId: booking.id },
    })
  })

  console.log(`[BOOKING CODE] ${body.email}: ${code}`)
  broadcast()
  res.status(201).json({ bookingId: booking.id, holdExpiresAt })
})

/** Комбо 2в1: две записи по 30 мин (Boeing + Ми-2) с паузой bookingGapMin между ними. */
apiRouter.post('/public/bookings/combo', async (req, res) => {
  const body = req.body
  const date = String(body.date ?? '')
  const startTime = String(body.startTime ?? '')
  const name = String(body.name ?? '').trim()
  const phone = String(body.phone ?? '').trim()
  const email = String(body.email ?? '').trim()
  if (!date || !startTime || !name || !phone || !email) {
    return res.status(400).json({ error: 'Заполните дату, время, имя, телефон и email', code: 'VALIDATION' })
  }

  const storeCheck = readStore()
  const gapMin = bookingGapMin(storeCheck)
  const firstDur = 30
  const secondStart = addMinutesToTime(startTime, firstDur + gapMin)
  const nowIso = new Date().toISOString()
  const dayStatus = getDayStatus(storeCheck, date)
  if (dayStatus === 'BLOCKED') {
    return res.status(400).json({ error: 'Эта дата заблокирована (ТО).', code: 'DATE_BLOCKED' })
  }

  const legFree = (simulatorSlug: string, legStart: string) => {
    if (isSlotBlockedByMaintenance(storeCheck, date, legStart, firstDur, simulatorSlug)) {
      return false
    }
    return !storeCheck.bookings.some(
      (b) =>
        b.date === date &&
        b.simulatorSlug === simulatorSlug &&
        isBookingOccupyingSlot(b, nowIso) &&
        intervalsOverlap(legStart, firstDur, b.startTime, b.durationMin, gapMin),
    )
  }

  // Порядок ног: сначала пробуем Boeing→Ми-2, иначе Ми-2→Boeing (если самолёт занят в якоре)
  const orderCandidates: Array<Array<{ simulatorSlug: string; startTime: string; durationMin: number }>> = [
    [
      { simulatorSlug: 'boeing-737', startTime, durationMin: firstDur },
      { simulatorSlug: 'mi-2', startTime: secondStart, durationMin: firstDur },
    ],
    [
      { simulatorSlug: 'mi-2', startTime, durationMin: firstDur },
      { simulatorSlug: 'boeing-737', startTime: secondStart, durationMin: firstDur },
    ],
  ]
  const legs =
    orderCandidates.find((candidate) =>
      candidate.every((leg) => legFree(leg.simulatorSlug, leg.startTime)),
    ) ?? null
  if (!legs) {
    return res.status(409).json({
      error: `На ${startTime} нет свободной пары слотов 2в1 (с паузой ${gapMin} мин). Выберите другое время.`,
      code: 'SLOT_TAKEN',
    })
  }

  const todayKey = toDateKey(getStoreNow(storeCheck))
  const birthdayPromo = promoByType(storeCheck.promos, 'BIRTHDAY')
  const happyPromo = promoByType(storeCheck.promos, 'HAPPY_HOURS')
  if (body.isBirthdayPromo && !isPromoUsableOnDate(birthdayPromo, todayKey)) {
    return res.status(400).json({
      error: 'Акция «День рождения» сейчас недоступна (срок или отключена).',
      code: 'PROMO_INACTIVE',
    })
  }
  if (body.isHappyHoursPromo && !isPromoUsableOnDate(happyPromo, todayKey)) {
    return res.status(400).json({
      error: 'Акция «Счастливые часы» сейчас недоступна (срок или отключена).',
      code: 'PROMO_INACTIVE',
    })
  }

  const holdExpiresAt = new Date(Date.now() + EMAIL_HOLD_MS).toISOString()
  const code = generateCode(6)
  const comboGroupId = newId()
  const notes: string[] = ['2в1']
  if (body.isHappyHoursPromo && happyPromo) notes.push(promoNoteLabel(happyPromo))
  if (body.isBirthdayPromo && birthdayPromo) notes.push(promoNoteLabel(birthdayPromo))
  const promoNote = notes.join(', ')
  let comment = String(body.comment ?? '')
  if (!comment.includes('2в1')) {
    comment = comment.trim() ? `2в1. ${comment.trim()}` : '2в1'
  }
  if (body.isHappyHoursPromo && !comment.includes('«Счастливые часы»')) {
    comment = `«Счастливые часы». ${comment}`
  }

  const bookings = legs.map((leg) => ({
    id: newId(),
    date,
    startTime: leg.startTime,
    endTime: addMinutesToTime(leg.startTime, leg.durationMin),
    durationMin: leg.durationMin,
    simulatorSlug: leg.simulatorSlug,
    name,
    phone,
    email,
    status: 'PENDING_CONFIRMATION' as const,
    paid: false,
    paymentMethod: body.paymentMethod === 'OFFLINE' ? 'OFFLINE' : 'ONLINE',
    comment,
    isBirthdayPromo: !!body.isBirthdayPromo,
    birthdayDate: body.birthdayDate,
    certificateNumber: body.certificateNumber,
    promoNote,
    holdExpiresAt,
    otpResendCount: 0,
    comboGroupId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }))

  await updateStore((s) => {
    for (const booking of bookings) {
      s.bookings.push(booking as Booking)
    }
    s.pendingCodes.push({
      bookingId: bookings[0].id,
      code,
      expiresAt: holdExpiresAt,
      sentAt: new Date().toISOString(),
    })
    // второй id тоже подтверждается тем же кодом
    s.pendingCodes.push({
      bookingId: bookings[1].id,
      code,
      expiresAt: holdExpiresAt,
      sentAt: new Date().toISOString(),
    })
    pushNotification(s, {
      kind: 'booking',
      title: 'Новая бронь 2в1 с сайта',
      body: `${name} · ${formatDisplayDate(date)} ${startTime}+${secondStart} · Boeing+Ми-2`,
      href: notifHref('/admin', bookings[0].id, { date }),
      meta: { bookingId: bookings[0].id, date, comboGroupId },
    })
    pushLog(s, {
      message: `Бронь 2в1 с сайта: ${name} · ${formatDisplayDate(date)} ${startTime}`,
      context: 'booking',
      meta: { bookingId: bookings[0].id },
    })
  })

  console.log(`[BOOKING CODE COMBO] ${email}: ${code}`)
  broadcast()
  res.status(201).json({
    bookingId: bookings[0].id,
    bookingIds: bookings.map((b) => b.id),
    holdExpiresAt,
    comboGroupId,
  })
})

/** Пока почта не подключена — единственный валидный OTP (и после resend тоже). */
const DEV_OTP_CODE = '123456'

apiRouter.post('/public/bookings/:id/confirm', async (req, res) => {
  const id = String(req.params.id)
  const code = String(req.body.code ?? '').trim()
  const store = readStore()
  const booking = store.bookings.find((b) => b.id === id)
  if (!booking) return res.status(404).json({ error: 'NOT_FOUND' })
  if (booking.status === 'EXPIRED') {
    return res.status(400).json({ error: 'CODE_EXPIRED', message: 'Истёк код подтверждения' })
  }
  if (booking.status !== 'PENDING_CONFIRMATION') {
    return res.status(400).json({ error: 'ALREADY_CONFIRMED' })
  }
  const nowIso = new Date().toISOString()
  if (booking.holdExpiresAt && booking.holdExpiresAt < nowIso) {
    await updateStore((s) => {
      const b = s.bookings.find((x) => x.id === id)
      if (b && b.status === 'PENDING_CONFIRMATION') {
        b.status = 'EXPIRED'
        b.updatedAt = nowIso
      }
      if (b?.comboGroupId) {
        for (const row of s.bookings) {
          if (row.comboGroupId === b.comboGroupId && row.status === 'PENDING_CONFIRMATION') {
            row.status = 'EXPIRED'
            row.updatedAt = nowIso
          }
        }
      }
    })
    broadcast()
    return res.status(400).json({ error: 'CODE_EXPIRED', message: 'Истёк код подтверждения' })
  }
  // Пока без реальной почты — сравниваем только с фиксированным кодом
  if (code !== DEV_OTP_CODE) {
    return res.status(400).json({ error: 'INVALID_CODE', message: 'Неверный код' })
  }

  await updateStore((s) => {
    const b = s.bookings.find((x) => x.id === id)
    if (!b) return
    const groupIds = new Set<string>([id])
    if (b.comboGroupId) {
      for (const row of s.bookings) {
        if (row.comboGroupId === b.comboGroupId) groupIds.add(row.id)
      }
    }
    for (const bid of groupIds) {
      const row = s.bookings.find((x) => x.id === bid)
      if (!row || row.status !== 'PENDING_CONFIRMATION') continue
      row.status = 'WAITING'
      row.holdExpiresAt = undefined
      row.updatedAt = new Date().toISOString()
    }
    s.pendingCodes = s.pendingCodes.filter((c) => !groupIds.has(c.bookingId))
    pushNotification(s, {
      kind: 'booking',
      title: 'Email подтверждён',
      body: `${b.name} · ${formatDisplayDate(b.date)} ${b.startTime}`,
      href: notifHref('/admin', b.id, { date: b.date }),
      meta: { bookingId: b.id, date: b.date },
    })
  })
  broadcast()
  res.json(readStore().bookings.find((b) => b.id === id))
})

apiRouter.post('/public/bookings/:id/resend-code', async (req, res) => {
  const id = String(req.params.id)
  const store = readStore()
  const booking = store.bookings.find((b) => b.id === id)
  if (!booking) return res.status(404).json({ error: 'NOT_FOUND' })
  if (booking.status !== 'PENDING_CONFIRMATION') {
    return res.status(400).json({ error: 'NOT_PENDING' })
  }
  if ((booking.otpResendCount ?? 0) >= 1) {
    return res.status(429).json({ error: 'RESEND_LIMIT', message: 'Повторная отправка доступна один раз' })
  }
  const nowIso = new Date().toISOString()
  // Общий лимит 5 мин от заявки — resend таймер не продлевает
  if (booking.holdExpiresAt && booking.holdExpiresAt < nowIso) {
    return res.status(400).json({ error: 'CODE_EXPIRED', message: 'Истёк код подтверждения' })
  }
  const last = [...store.pendingCodes].reverse().find((c) => c.bookingId === id)
  if (last && Date.now() - new Date(last.sentAt).getTime() < 60_000) {
    return res.status(429).json({ error: 'RESEND_TOO_SOON' })
  }
  const code = generateCode(6)
  const holdExpiresAt =
    booking.holdExpiresAt ?? new Date(Date.now() + EMAIL_HOLD_MS).toISOString()
  await updateStore((s) => {
    const b = s.bookings.find((x) => x.id === id)
    if (!b) return
    b.otpResendCount = (b.otpResendCount ?? 0) + 1
    b.updatedAt = new Date().toISOString()
    if (b.comboGroupId) {
      for (const row of s.bookings) {
        if (row.comboGroupId === b.comboGroupId) {
          row.otpResendCount = b.otpResendCount
          row.updatedAt = b.updatedAt
        }
      }
    }
    // Обновляем/добавляем код для всех id группы (срок = исходный holdExpiresAt)
    const groupIds = b.comboGroupId
      ? s.bookings.filter((x) => x.comboGroupId === b.comboGroupId).map((x) => x.id)
      : [id]
    s.pendingCodes = s.pendingCodes.filter((c) => !groupIds.includes(c.bookingId))
    const sentAt = new Date().toISOString()
    for (const bid of groupIds) {
      s.pendingCodes.push({ bookingId: bid, code, expiresAt: holdExpiresAt, sentAt })
    }
  })
  console.log(`[BOOKING CODE] ${booking.email}: ${code}`)
  res.json({ ok: true, resendLeft: 0, holdExpiresAt })
})

apiRouter.post('/public/certificates', async (req, res) => {
  const body = req.body
  const store = readStore()
  const simulatorSlug = String(body.simulatorSlug ?? 'boeing-737')
  const durationMin = Number(body.durationMin) || 60
  const designColor = defaultDesignColor(store, simulatorSlug, body.designColor, durationMin)
  const design = designByKey(storeDesigns(store), designColor)
  const number = nextCertificateNumber(store, designColor)
  if (isCertificateNumberTaken(store.certificates, number)) {
    return res.status(409).json({
      error: `Номер сертификата «${number}» уже занят. Обновите страницу и попробуйте снова.`,
      code: 'CERT_NUMBER_TAKEN',
    })
  }

  const email = String(body.email ?? '').trim()
  if (!email) {
    return res.status(400).json({ error: 'Укажите email для отправки сертификата', code: 'VALIDATION' })
  }

  const today = localDateKey(getStoreNow(readStore()))
  const fromDate = new Date(`${today}T12:00:00+03:00`)
  const validTo = localDateKey(defaultCertificateValidTo(fromDate))
  const holdExpiresAt = new Date(Date.now() + EMAIL_HOLD_MS).toISOString()
  const code = generateCode(6)

  const cert: Certificate = {
    id: newId(),
    number,
    phone: body.phone,
    email,
    fullName: `${body.firstName} ${body.lastName}`.trim(),
    durationMin: design.durationMin || durationMin,
    paymentStatus: 'PAID',
    paymentMethod: body.paymentMethod === 'OFFLINE' ? 'OFFLINE' : 'ONLINE',
    validFrom: today,
    validTo,
    simulatorSlug: design.simulatorSlug || simulatorSlug,
    status: 'PENDING_CONFIRMATION',
    designColor,
    comment: body.comment ?? '',
    createdAt: new Date().toISOString(),
    holdExpiresAt,
    otpResendCount: 0,
  }

  await updateStore((s) => {
    s.certificates.unshift(cert)
    s.counters.certificate += 1
    s.pendingCodes.push({
      bookingId: cert.id,
      code,
      expiresAt: holdExpiresAt,
      sentAt: new Date().toISOString(),
    })
    pushLog(s, {
      message: `Сертификат с сайта (ожидает email): ${cert.number} · ${cert.fullName}`,
      context: 'certificate',
      meta: { certificateId: cert.id },
    })
  })
  broadcast()
  console.log(`[CERTIFICATE CODE] ${cert.email}: ${code} (dev OTP ${DEV_OTP_CODE})`)
  res.status(201).json({
    certificateId: cert.id,
    number: cert.number,
    holdExpiresAt,
  })
})

apiRouter.post('/public/certificates/:id/confirm', async (req, res) => {
  const id = String(req.params.id)
  const code = String(req.body.code ?? '').trim()
  const store = readStore()
  const cert = store.certificates.find((c) => c.id === id)
  if (!cert) return res.status(404).json({ error: 'NOT_FOUND' })
  if (cert.status === 'EXPIRED') {
    return res.status(400).json({ error: 'CODE_EXPIRED', message: 'Истёк код подтверждения' })
  }
  if (cert.status !== 'PENDING_CONFIRMATION') {
    return res.status(400).json({ error: 'ALREADY_CONFIRMED' })
  }
  const nowIso = new Date().toISOString()
  if (cert.holdExpiresAt && cert.holdExpiresAt < nowIso) {
    await updateStore((s) => {
      const c = s.certificates.find((x) => x.id === id)
      if (c && c.status === 'PENDING_CONFIRMATION') {
        c.status = 'EXPIRED'
        c.holdExpiresAt = undefined
      }
      s.pendingCodes = s.pendingCodes.filter((p) => p.bookingId !== id)
    })
    broadcast()
    return res.status(400).json({ error: 'CODE_EXPIRED', message: 'Истёк код подтверждения' })
  }
  if (code !== DEV_OTP_CODE) {
    return res.status(400).json({ error: 'INVALID_CODE', message: 'Неверный код' })
  }

  await updateStore((s) => {
    const c = s.certificates.find((x) => x.id === id)
    if (!c || c.status !== 'PENDING_CONFIRMATION') return
    c.status = 'ACTIVE'
    c.holdExpiresAt = undefined
    s.pendingCodes = s.pendingCodes.filter((p) => p.bookingId !== id)
    pushNotification(s, {
      kind: 'certificate',
      title: 'Продан сертификат',
      body: `${c.number} · ${c.fullName} · ${c.durationMin} мин · на сайте`,
      href: notifHref('/admin/certificates', c.id),
      meta: { certificateId: c.id },
    })
    pushLog(s, {
      message: `Сертификат подтверждён: ${c.number} · ${c.fullName}`,
      context: 'certificate',
      meta: { certificateId: c.id },
    })
  })
  broadcast()
  const confirmed = readStore().certificates.find((c) => c.id === id)
  res.json(confirmed)
})

apiRouter.post('/public/certificates/:id/resend-code', async (req, res) => {
  const id = String(req.params.id)
  const store = readStore()
  const cert = store.certificates.find((c) => c.id === id)
  if (!cert) return res.status(404).json({ error: 'NOT_FOUND' })
  if (cert.status !== 'PENDING_CONFIRMATION') {
    return res.status(400).json({ error: 'NOT_PENDING' })
  }
  if ((cert.otpResendCount ?? 0) >= 1) {
    return res.status(429).json({ error: 'RESEND_LIMIT', message: 'Повторная отправка доступна один раз' })
  }
  const nowIso = new Date().toISOString()
  if (cert.holdExpiresAt && cert.holdExpiresAt < nowIso) {
    return res.status(400).json({ error: 'CODE_EXPIRED', message: 'Истёк код подтверждения' })
  }
  const last = [...store.pendingCodes].reverse().find((c) => c.bookingId === id)
  if (last && Date.now() - new Date(last.sentAt).getTime() < 60_000) {
    return res.status(429).json({ error: 'RESEND_TOO_SOON' })
  }
  const code = generateCode(6)
  const holdExpiresAt =
    cert.holdExpiresAt ?? new Date(Date.now() + EMAIL_HOLD_MS).toISOString()
  await updateStore((s) => {
    const c = s.certificates.find((x) => x.id === id)
    if (!c) return
    c.otpResendCount = (c.otpResendCount ?? 0) + 1
    s.pendingCodes = s.pendingCodes.filter((p) => p.bookingId !== id)
    s.pendingCodes.push({
      bookingId: id,
      code,
      expiresAt: holdExpiresAt,
      sentAt: new Date().toISOString(),
    })
  })
  console.log(`[CERTIFICATE CODE] ${cert.email}: ${code} (dev OTP ${DEV_OTP_CODE})`)
  res.json({ ok: true, resendLeft: 0, holdExpiresAt })
})

// --- Session info ---
apiRouter.get('/auth/me', sessionMiddleware, (req, res) => {
  const user = readStore().users.find((u) => u.id === req.session!.userId)!
  res.json(user)
})

// --- Admin (authenticated) ---
apiRouter.use('/admin', sessionMiddleware)

apiRouter.get('/admin/bookings', async (req, res) => {
  const date = req.query.date ? String(req.query.date) : toDateKey(getStoreNow(readStore()))
  let completed = false
  await updateStore((s) => {
    const before = s.bookings.filter((b) => b.status === 'IN_PROGRESS').map((b) => b.id)
    autoCompletePastBookings(s)
    completed = before.some((id) => s.bookings.find((b) => b.id === id)?.status === 'DONE')
  })
  if (completed) broadcast()
  const store = readStore()
  res.json(filterBookingsForRole(store, req.session!.role, req.session!.userId, date))
})

/** Полная выгрузка записей (бэкап перед деплоем). Только ADMIN. */
apiRouter.get('/admin/bookings/export', requireRoles('ADMIN'), (_req, res) => {
  const store = readStore()
  res.json(buildBookingsExport(store.bookings))
})

/**
 * Загрузка записей из JSON (тот же формат, что export / Excel→JSON).
 * mode=replace (по умолчанию) — заменить все записи; merge — дописать/обновить по id.
 * Только ADMIN.
 */
apiRouter.post('/admin/bookings/import', requireRoles('ADMIN'), async (req, res) => {
  const { bookings: rawList, mode } = parseBookingsImportBody(req.body)
  const silent = Boolean((req.body as { silent?: boolean })?.silent)
  const isFinal = (req.body as { final?: boolean })?.final !== false
  if (!rawList.length) {
    return res.status(400).json({ error: 'В файле нет массива bookings', code: 'EMPTY' })
  }
  const store = readStore()
  const todayKey = localDateKey(getStoreNow(store))
  const nowIso = new Date().toISOString()
  const normalized: Booking[] = []
  let skipped = 0
  for (const row of rawList) {
    const b = normalizeImportedBooking(row, { todayKey, nowIso })
    if (!b) {
      skipped++
      continue
    }
    normalized.push(b)
  }
  if (!normalized.length) {
    return res.status(400).json({
      error: 'Не удалось разобрать ни одной записи',
      code: 'INVALID',
      skipped,
    })
  }

  await updateStore((s) => {
    if (mode === 'merge') {
      const byId = new Map(s.bookings.map((b) => [b.id, b]))
      for (const b of normalized) {
        byId.set(b.id, b)
      }
      s.bookings = [...byId.values()]
    } else {
      s.bookings = normalized
    }
    autoCompletePastBookings(s)
    if (!silent) {
      pushLog(s, {
        message: `Импорт записей (${mode}): ${normalized.length} шт., пропуск ${skipped}`,
        context: 'booking',
        meta: {
          imported: String(normalized.length),
          skipped: String(skipped),
          mode,
        },
      })
    }
  })
  // Промежуточные чанки без broadcast — меньше дёрганья UI; финал — полный reload
  if (isFinal) broadcast()
  res.json({
    ok: true,
    mode,
    imported: normalized.length,
    skipped,
    total: readStore().bookings.length,
  })
})

apiRouter.post('/admin/bookings', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const body = req.body
  if (body.simulatorSlug === 'mi-2' && Number(body.durationMin) > 60) {
    res.status(400).json({ error: 'Для Ми-2 максимальная длительность — 60 минут' })
    return
  }
  const booking: Booking = {
    id: body.id ? String(body.id) : newId(),
    date: body.date,
    startTime: body.startTime,
    endTime: body.endTime ?? addMinutesToTime(body.startTime, body.durationMin),
    durationMin: body.durationMin,
    simulatorSlug: body.simulatorSlug,
    name: body.name,
    phone: body.phone,
    email: body.email ?? '',
    // Новые записи всегда «Ожидаем»; при restore из архива можно передать статус
    status: body.id ? (body.status ?? 'WAITING') : 'WAITING',
    paid: !!body.paid,
    paymentMethod: body.paymentMethod ?? 'OFFLINE',
    comment: body.comment ?? '',
    isBirthdayPromo: !!body.isBirthdayPromo,
    birthdayDate: body.birthdayDate,
    certificateNumber: body.certificateNumber,
    promoNote: body.promoNote,
    holdExpiresAt: body.holdExpiresAt,
    pilotUserId: body.pilotUserId ? String(body.pilotUserId) : undefined,
    comboGroupId: body.comboGroupId,
    createdAt: body.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const storePre = readStore()
  if (
    isDateFullyClosed(storePre, booking.date, booking.simulatorSlug) ||
    isSlotBlockedByMaintenance(
      storePre,
      booking.date,
      booking.startTime,
      booking.durationMin,
      booking.simulatorSlug,
    )
  ) {
    return res.status(400).json({
      error: 'Этот день или слот закрыт (ТО / блокировка). Выберите другую дату или время.',
      code: 'DATE_BLOCKED',
    })
  }
  const nowAdmin = new Date().toISOString()
  // В админке пауза gap не блокирует: только жёсткое пересечение времени полётов.
  // Пауза bookingGapMin действует для публичного бронирования на сайте.
  const conflict = storePre.bookings.find(
    (b) =>
      b.id !== booking.id &&
      b.date === booking.date &&
      b.simulatorSlug === booking.simulatorSlug &&
      isBookingOccupyingSlot(b, nowAdmin) &&
      intervalsOverlap(
        booking.startTime,
        booking.durationMin,
        b.startTime,
        b.durationMin,
        0,
      ),
  )
  if (conflict) {
    const simLabel = conflict.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
    return res.status(409).json({
      error: `Время занято: уже есть запись «${conflict.name}» ${conflict.startTime}–${conflict.endTime} (${simLabel}). Выберите другое время.`,
      code: 'SLOT_TAKEN',
    })
  }
  await updateStore((s) => {
    if (body.id) {
      s.bookings = s.bookings.filter((b) => b.id !== booking.id)
      clearArchiveEntity(s, 'bookings', booking.id)
    }
    s.bookings.push(booking)
    if (!body.id) {
      const simLabel = booking.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
      pushNotification(s, {
        kind: 'booking',
        title: 'Новая запись в админке',
body: `${booking.name} · ${formatDisplayDate(booking.date)} ${booking.startTime} · ${simLabel}`,
      href: notifHref('/admin', booking.id, { date: booking.date }),
      meta: { bookingId: booking.id, date: booking.date },
      })
      pushLog(s, {
        message: `Запись создана в админке: ${booking.name} · ${formatDisplayDate(booking.date)} ${booking.startTime}`,
        context: 'booking',
        meta: { bookingId: booking.id },
      })
    }
  })
  broadcast()
  res.status(201).json(booking)
})

apiRouter.patch('/admin/bookings/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const body = req.body
  let updated: Booking | undefined
  /** null — ок; строка — причина отказа (не boolean: иначе tsc сужает до false после callback). */
  let rejected: 'mi2' | 'blocked' | 'pilot' | null = null
  await updateStore((s) => {
    const b = s.bookings.find((x) => x.id === id)
    if (!b) return
    const nextSlug = body.simulatorSlug ?? b.simulatorSlug
    const nextDur = body.durationMin ?? b.durationMin
    const nextDate = body.date ?? b.date
    const nextStart = body.startTime ?? b.startTime
    if (nextSlug === 'mi-2' && Number(nextDur) > 60) {
      rejected = 'mi2'
      return
    }
    // ТО/блокировку проверяем только при смене даты/слота/тренажёра (не блокируем правку имени и т.п.)
    const slotChanged =
      nextDate !== b.date ||
      nextStart !== b.startTime ||
      Number(nextDur) !== b.durationMin ||
      nextSlug !== b.simulatorSlug
    if (
      slotChanged &&
      (isDateFullyClosed(s, nextDate, nextSlug) ||
        isSlotBlockedByMaintenance(s, nextDate, nextStart, Number(nextDur), nextSlug))
    ) {
      rejected = 'blocked'
      return
    }
    const before = {
      name: b.name,
      startTime: b.startTime,
      endTime: b.endTime,
      durationMin: b.durationMin,
      simulatorSlug: b.simulatorSlug,
      status: b.status,
      paid: b.paid,
      paymentMethod: b.paymentMethod,
      comment: b.comment,
      phone: b.phone,
      email: b.email,
    }
    const nextStatus = String(body.status ?? b.status ?? '')
    const nextPilot =
      'pilotUserId' in body
        ? body.pilotUserId
          ? String(body.pilotUserId)
          : undefined
        : b.pilotUserId
    if (
      (nextStatus === 'DONE' ||
        nextStatus === 'IN_PROGRESS' ||
        nextStatus === 'CONFIRMED') &&
      !nextPilot
    ) {
      rejected = 'pilot'
      return
    }
    Object.assign(b, body, { updatedAt: new Date().toISOString() })
    if ('pilotUserId' in body) {
      b.pilotUserId = body.pilotUserId ? String(body.pilotUserId) : undefined
    }
    // CONFIRMED → IN_PROGRESS / IN_PROGRESS → DONE по времени
    autoCompletePastBookings(s)
    // Синхронизация с графиком при назначении пилота
    if (
      (b.status === 'DONE' ||
        b.status === 'IN_PROGRESS' ||
        b.status === 'CONFIRMED') &&
      b.pilotUserId
    ) {
      ensureStaffShift(s, {
        date: b.date,
        userId: b.pilotUserId,
        simulatorSlug: b.simulatorSlug,
      })
    }
    updated = b
    const changed =
      before.name !== b.name ||
      before.startTime !== b.startTime ||
      before.endTime !== b.endTime ||
      before.durationMin !== b.durationMin ||
      before.simulatorSlug !== b.simulatorSlug ||
      before.status !== b.status ||
      before.paid !== b.paid ||
      before.paymentMethod !== b.paymentMethod ||
      before.comment !== b.comment ||
      before.phone !== b.phone ||
      before.email !== b.email
    if (changed) {
      const simLabel = b.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
      pushNotification(s, {
        kind: 'booking',
        title: 'Запись изменена',
        body: `${b.name} · ${formatDisplayDate(b.date)} ${b.startTime}–${b.endTime} · ${simLabel}`,
        href: notifHref('/admin', b.id, { date: b.date }),
        meta: { bookingId: b.id, date: b.date },
      })
      pushLog(s, {
        message: `Запись изменена: ${b.name} · ${formatDisplayDate(b.date)} ${b.startTime} → ${b.status}`,
        context: 'booking',
        meta: { bookingId: b.id, status: b.status },
      })
    }
  })
  if (rejected === 'mi2') {
    res.status(400).json({ error: 'Для Ми-2 максимальная длительность — 60 минут' })
    return
  }
  if (rejected === 'blocked') {
    res.status(400).json({
      error: 'Этот день или слот закрыт (ТО / блокировка). Выберите другую дату или время.',
      code: 'DATE_BLOCKED',
    })
    return
  }
  if (rejected === 'pilot') {
    res.status(400).json({
      error:
        'Укажите пилота: для статусов «Подтверждена», «В процессе» и «Закончили» пилот обязателен.',
      code: 'PILOT_REQUIRED',
    })
    return
  }
  broadcast()
  res.json(updated)
})

apiRouter.delete('/admin/bookings/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const actor = archiveActor(req)
  let archived
  await updateStore((s) => {
    const prev = s.bookings.find((b) => b.id === id)
    if (!prev) return
    const sim = prev.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
    archived = pushArchive(s, {
      section: 'bookings',
      entityId: prev.id,
      title: prev.name,
      summary: `${formatDisplayDate(prev.date)} ${prev.startTime}–${prev.endTime} · ${sim} · ${prev.phone}`,
      payload: prev,
      ...actor,
    })
    s.bookings = s.bookings.filter((b) => b.id !== id)
    pushLog(s, {
      message: `Запись удалена: ${prev.name} · ${formatDisplayDate(prev.date)} ${prev.startTime}`,
      context: 'booking',
      meta: { bookingId: prev.id },
    })
  })
  broadcast()
  res.json({ ok: true, archived })
})

apiRouter.get('/admin/calendar', (req, res) => {
  const { from, to } = calendarRangeForRole(req.session!.role)
  const store = readStore()
  const days = buildCalendarDays(store, from, to).map((d) => ({
    ...d,
    /** День полностью закрыт (BLOCKED или ТО на весь зал) — запись недоступна */
    fullyClosed: isDateFullyClosed(store, d.date),
  }))
  res.json({
    days,
    range: { from: toDateKey(from), to: toDateKey(to) },
  })
})

const CALENDAR_STATUS_LABEL: Record<CalendarDayStatus, string> = {
  OPEN: 'открыт',
  HOLIDAY: 'выходной',
  BLOCKED: 'заблокирован',
}

apiRouter.put('/admin/calendar/:date', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const date = String(req.params.date)
  const status = req.body.status as CalendarDayStatus
  await updateStore((s) => {
    s.calendar[date] = status
    pushNotification(s, {
      kind: 'calendar',
      title: 'Изменён статус дня',
      body: `${formatDisplayDate(date)} → ${CALENDAR_STATUS_LABEL[status] ?? status}`,
      href: '/admin/schedule-settings',
      meta: { date, status },
    })
  })
  broadcast()
  res.json({ date, status })
})

apiRouter.post('/admin/calendar/toggle-holidays', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const { dates } = req.body as { dates: string[] }
  await updateStore((s) => {
    for (const d of dates) {
      const cur = getDayStatus(s, d)
      s.calendar[d] = cur === 'HOLIDAY' ? 'OPEN' : 'HOLIDAY'
    }
    const sample = dates.slice(0, 3).map(formatDisplayDate).join(', ')
    const more = dates.length > 3 ? ` и ещё ${dates.length - 3}` : ''
    pushNotification(s, {
      kind: 'calendar',
      title: 'Обновлены выходные в календаре',
      body: dates.length ? `${sample}${more}` : 'Без дат',
      href: '/admin/schedule-settings',
      meta: { count: String(dates.length) },
    })
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.post('/admin/calendar/toggle-blocked', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const { dates } = req.body as { dates: string[] }
  await updateStore((s) => {
    for (const d of dates) {
      const cur = getDayStatus(s, d)
      if (cur === 'BLOCKED') {
        // Снимаем календарную блокировку…
        delete s.calendar[d]
        // …и полное ТО «весь день · весь зал»: иначе сайт остаётся закрытым
        // через isDateFullyClosed, хотя в календаре уже OPEN (баг дашборда).
        s.maintenance = (s.maintenance ?? []).filter((m) => {
          const n = normalizeMaintenance(m)
          if (n.date !== d) return true
          const fullDayAllHall = !n.simulatorSlug && !n.startTime && !n.endTime
          return !fullDayAllHall
        })
      } else {
        s.calendar[d] = 'BLOCKED'
      }
    }
    const sample = dates.slice(0, 3).map(formatDisplayDate).join(', ')
    const more = dates.length > 3 ? ` и ещё ${dates.length - 3}` : ''
    pushNotification(s, {
      kind: 'calendar',
      title: 'Обновлены блокировки дней',
      body: dates.length ? `${sample}${more}` : 'Без дат',
      href: '/admin/schedule-settings',
      meta: { count: String(dates.length) },
    })
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.get('/admin/staff-shifts', (req, res) => {
  const month = String(req.query.month ?? '')
  const store = readStore()
  const role = req.session!.role
  const userId = req.session!.userId
  let rows = store.staffShifts.filter((sh) => sh.date.startsWith(month))
  // В ЛК пилот видит только свои смены — как в «Часы пилотов»
  if (role === 'PILOT') {
    rows = rows.filter((sh) => sh.userId === userId)
  }
  res.json(
    rows.map((sh) => ({
      ...sh,
      user: store.users.find((u) => u.id === sh.userId),
    })),
  )
})

apiRouter.post('/admin/staff-shifts', async (req, res) => {
  const isPilot = req.session!.role === 'PILOT'
  const store = readStore()
  const userId = isPilot ? req.session!.userId : String(req.body.userId ?? '')
  const user = store.users.find((u) => u.id === userId)
  if (!user) return res.status(400).json({ error: 'USER_REQUIRED' })
  if (isPilot && !user.pilotSimulators.includes(req.body.simulatorSlug)) {
    return res.status(403).json({ error: 'SIMULATOR_FORBIDDEN' })
  }
  const restoreId = typeof req.body.id === 'string' ? req.body.id : ''
  const shift = {
    id: restoreId || newId(),
    date: req.body.date,
    userId,
    simulatorSlug: req.body.simulatorSlug,
    createdAt: req.body.createdAt ?? new Date().toISOString(),
  }
  const simLabel = shift.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
  const actorId = req.session!.userId
  await updateStore((s) => {
    if (restoreId) {
      s.staffShifts = s.staffShifts.filter((x) => x.id !== shift.id)
      clearArchiveEntity(s, 'staff_shifts', shift.id)
    }
    s.staffShifts.push(shift)
    // Пилоту — только если смену назначил кто-то другой
    if (!restoreId && userId !== actorId) {
      pushNotification(s, {
        kind: 'staff_shift',
        title: 'Вам назначена смена',
        body: `${formatDisplayDate(shift.date)} · ${simLabel}`,
        href: notifHref('/admin/staff-schedule', shift.id, { date: shift.date }),
        targetUserId: userId,
        meta: { shiftId: shift.id, date: shift.date },
      })
    }
    if (!restoreId && user) {
      pushNotification(s, {
        kind: 'staff_shift',
        title: 'Обновление графика персонала',
        body: `${user.fullName} · ${formatDisplayDate(shift.date)} · ${simLabel}`,
        href: notifHref('/admin/staff-schedule', shift.id, { date: shift.date }),
        meta: { shiftId: shift.id, date: shift.date, userId },
      })
    }
  })
  broadcast()
  res.status(201).json({ ...shift, user })
})

apiRouter.delete('/admin/staff-shifts/:id', async (req, res) => {
  const id = String(req.params.id)
  const store = readStore()
  const shift = store.staffShifts.find((s) => s.id === id)
  if (!shift) return res.status(404).json({ error: 'NOT_FOUND' })
  if (req.session!.role === 'PILOT' && shift.userId !== req.session!.userId) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  const pilot = store.users.find((u) => u.id === shift.userId)
  const simLabel = shift.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
  const actorId = req.session!.userId
  const actor = archiveActor(req)
  await updateStore((s) => {
    pushArchive(s, {
      section: 'staff_shifts',
      entityId: shift.id,
      title: pilot?.fullName ?? 'Пилот',
      summary: `${formatDisplayDate(shift.date)} · ${simLabel}`,
      payload: { ...shift, userName: pilot?.fullName },
      ...actor,
    })
    s.staffShifts = s.staffShifts.filter((x) => x.id !== id)
    if (shift.userId !== actorId) {
      pushNotification(s, {
        kind: 'staff_shift',
        title: 'Смена снята',
        body: `${formatDisplayDate(shift.date)} · ${simLabel}`,
        href: notifHref('/admin/staff-schedule', undefined, { date: shift.date }),
        targetUserId: shift.userId,
        meta: { date: shift.date },
      })
    }
    pushNotification(s, {
      kind: 'staff_shift',
      title: 'Смена удалена из графика',
      body: `${pilot?.fullName ?? 'Пилот'} · ${formatDisplayDate(shift.date)} · ${simLabel}`,
      href: notifHref('/admin/staff-schedule', undefined, { date: shift.date }),
      meta: { date: shift.date, userId: shift.userId },
    })
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.get('/admin/notifications', (req, res) => {
  const store = readStore()
  const rows = notificationsForUser(store, req.session!.role, req.session!.userId)
  res.json({
    items: rows,
    unread: rows.filter((n) => !n.read).length,
  })
})

apiRouter.post('/admin/notifications/:id/read', async (req, res) => {
  const id = String(req.params.id)
  const userId = req.session!.userId
  const role = req.session!.role
  await updateStore((s) => {
    const n = (s.notifications ?? []).find((x) => x.id === id)
    if (n && isNotificationVisible(n, role, userId)) {
      n.readBy[userId] = new Date().toISOString()
    }
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.post('/admin/notifications/read-all', async (req, res) => {
  const userId = req.session!.userId
  const role = req.session!.role
  await updateStore((s) => {
    const now = new Date().toISOString()
    for (const n of s.notifications ?? []) {
      if (isNotificationVisible(n, role, userId) && !n.readBy[userId]) {
        n.readBy[userId] = now
      }
    }
  })
  broadcast()
  res.json({ ok: true })
})

/** Часы пилотов — ДО hideFromPilots: пилот читает свои часы в ЛК */
apiRouter.get('/admin/pilot-hours', async (req, res) => {
  const month = String(req.query.month ?? '').trim()
  if (!/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ error: 'MONTH_REQUIRED' })
    return
  }
  // Досинхронизация: у полётов с пилотом должна быть смена в графике
  let synced = false
  await updateStore((s) => {
    for (const b of s.bookings) {
      if (!b.date.startsWith(month)) continue
      if (b.status !== 'DONE' && b.status !== 'IN_PROGRESS') continue
      if (!b.pilotUserId) continue
      if (
        ensureStaffShift(s, {
          date: b.date,
          userId: b.pilotUserId,
          simulatorSlug: b.simulatorSlug,
        })
      ) {
        synced = true
      }
    }
  })
  if (synced) broadcast()

  const store = readStore()
  const role = req.session!.role
  const userId = req.session!.userId

  const pilots = store.users.filter((u) => u.role === 'PILOT' && u.isActive)
  const scoped =
    role === 'PILOT' ? pilots.filter((u) => u.id === userId) : pilots
  const scopedIds = new Set(scoped.map((p) => p.id))

  const fact = new Map<string, number>()
  const entries: Array<{
    id: string
    date: string
    startTime: string
    endTime: string
    durationMin: number
    simulatorSlug: string
    status: string
    pilotUserId: string
    clientName: string
  }> = []
  for (const b of store.bookings) {
    if (!b.pilotUserId || !scopedIds.has(b.pilotUserId)) continue
    if (!b.date.startsWith(month)) continue
    if (b.status !== 'DONE' && b.status !== 'IN_PROGRESS') continue
    const sim = b.simulatorSlug === 'mi-2' ? 'mi-2' : 'boeing-737'
    const key = `${b.pilotUserId}:${sim}`
    fact.set(key, (fact.get(key) ?? 0) + Math.max(0, Number(b.durationMin) || 0))
    entries.push({
      id: b.id,
      date: b.date,
      startTime: b.startTime,
      endTime: b.endTime,
      durationMin: b.durationMin,
      simulatorSlug: sim,
      status: b.status,
      pilotUserId: b.pilotUserId,
      clientName: b.name,
    })
  }
  entries.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.startTime.localeCompare(b.startTime) ||
      a.clientName.localeCompare(b.clientName, 'ru'),
  )

  const shifts = (store.staffShifts ?? [])
    .filter((s) => s.date.startsWith(month) && scopedIds.has(s.userId))
    .map((s) => ({
      id: s.id,
      date: s.date,
      userId: s.userId,
      simulatorSlug: s.simulatorSlug === 'mi-2' ? 'mi-2' : 'boeing-737',
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.simulatorSlug.localeCompare(b.simulatorSlug))

  const saved = (store.pilotHours ?? []).filter((r) => r.month === month)
  const byKey = new Map(saved.map((r) => [`${r.userId}:${r.simulatorSlug}`, r]))

  const totals = []
  for (const p of scoped) {
    // Всегда оба тренажёра (или только назначенные пилоту) — в т.ч. с 0 минут
    const assigned = (p.pilotSimulators ?? []).filter(
      (s): s is 'boeing-737' | 'mi-2' => s === 'boeing-737' || s === 'mi-2',
    )
    const sims =
      assigned.length > 0 ? assigned : (['boeing-737', 'mi-2'] as const)
    for (const sim of sims) {
      const key = `${p.id}:${sim}`
      const hit = byKey.get(key)
      totals.push({
        id: hit?.id ?? `fact-${p.id}-${sim}-${month}`,
        month,
        userId: p.id,
        pilotName: p.fullName,
        simulatorSlug: sim,
        minutes: fact.get(key) ?? 0,
        comment: hit?.comment ?? '',
        fromBookings: true,
        updatedAt: hit?.updatedAt ?? new Date().toISOString(),
      })
    }
  }
  res.json({ month, totals, entries, shifts })
})

apiRouter.use('/admin', hideFromPilots)

apiRouter.get('/admin/certificates', async (_req, res) => {
  await updateStore((s) => {
    expireCertificatesInStore(s)
  })
  res.json(readStore().certificates)
})

apiRouter.post('/admin/certificates', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const body = req.body
  const isRestore = Boolean(body.id)
  // Новые из админки — всегда в офисе и оплачены; restore сохраняет исходный способ
  const paymentMethod = isRestore
    ? body.paymentMethod === 'ONLINE'
      ? 'ONLINE'
      : 'OFFLINE'
    : 'OFFLINE'
  const storeSnap = readStore()
  const simulatorSlug = String(body.simulatorSlug ?? 'boeing-737')
  const durationMin = Number(body.durationMin) || 60
  const designColor = defaultDesignColor(
    storeSnap,
    simulatorSlug,
    body.designColor,
    durationMin,
  )
  const design = designByKey(storeDesigns(storeSnap), designColor)
  const number = String(body.number ?? '').trim()
    ? normalizeCertificateNumber(body.number)
    : nextCertificateNumber(storeSnap, designColor)
  if (!number) {
    return res.status(400).json({ error: 'Укажите номер сертификата', code: 'VALIDATION' })
  }
  if (isCertificateNumberTaken(storeSnap.certificates, number, isRestore ? String(body.id) : null)) {
    return res.status(409).json({
      error: `Сертификат с номером «${number}» уже существует. Укажите другой номер.`,
      code: 'CERT_NUMBER_TAKEN',
    })
  }
  const cert: Certificate = {
    id: isRestore ? String(body.id) : newId(),
    number,
    phone: body.phone,
    email: String(body.email ?? '').trim(),
    fullName: body.fullName,
    durationMin: design.durationMin || durationMin,
    paymentStatus: 'PAID',
    paymentMethod,
    validFrom: body.validFrom,
    validTo: body.validTo,
    simulatorSlug: design.simulatorSlug || simulatorSlug,
    status: body.status ?? 'ACTIVE',
    designColor,
    comment: body.comment ?? '',
    createdAt: body.createdAt ?? new Date().toISOString(),
  }
  await updateStore((s) => {
    if (body.id) {
      s.certificates = s.certificates.filter((c) => c.id !== cert.id)
      clearArchiveEntity(s, 'certificates', cert.id)
    }
    s.certificates.unshift(cert)
    if (!body.id) s.counters.certificate += 1
    expireCertificatesInStore(s)
    if (!body.id) {
      pushNotification(s, {
        kind: 'certificate',
        title: 'Оформлен сертификат',
        body: `${cert.number} · ${cert.fullName} · ${cert.durationMin} мин · ${cert.paymentMethod === 'ONLINE' ? 'на сайте' : 'в офисе'}`,
        href: notifHref('/admin/certificates', cert.id),
        meta: { certificateId: cert.id },
      })
      pushLog(s, {
        message: `Сертификат в админке: ${cert.number} · ${cert.fullName}`,
        context: 'certificate',
        meta: { certificateId: cert.id },
      })
    }
  })
  broadcast()
  res.status(201).json(cert)
})

apiRouter.patch('/admin/certificates/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const storeSnap = readStore()
  if (req.body?.number != null) {
    const number = normalizeCertificateNumber(req.body.number)
    if (!number) {
      return res.status(400).json({ error: 'Укажите номер сертификата', code: 'VALIDATION' })
    }
    if (isCertificateNumberTaken(storeSnap.certificates, number, id)) {
      return res.status(409).json({
        error: `Сертификат с номером «${number}» уже существует. Укажите другой номер.`,
        code: 'CERT_NUMBER_TAKEN',
      })
    }
    req.body.number = number
  }
  let updated: Certificate | undefined
  await updateStore((s) => {
    const c = s.certificates.find((x) => x.id === id)
    if (c) {
      Object.assign(c, req.body)
      // Сертификат не может быть неоплаченным
      c.paymentStatus = 'PAID'
      if (req.body.paymentMethod === 'ONLINE' || req.body.paymentMethod === 'OFFLINE') {
        c.paymentMethod = req.body.paymentMethod
      }
      if (req.body.simulatorSlug || req.body.designColor) {
        c.designColor = defaultDesignColor(s, c.simulatorSlug, c.designColor)
      }
      expireCertificatesInStore(s)
    }
    updated = c
  })
  broadcast()
  res.json(updated)
})

apiRouter.delete('/admin/certificates/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const actor = archiveActor(req)
  await updateStore((s) => {
    const prev = s.certificates.find((c) => c.id === id)
    if (!prev) return
    pushArchive(s, {
      section: 'certificates',
      entityId: prev.id,
      title: prev.number,
      summary: `${prev.fullName} · ${prev.phone} · ${prev.durationMin} мин`,
      payload: prev,
      ...actor,
    })
    s.certificates = s.certificates.filter((c) => c.id !== id)
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.get('/admin/waiting-room', (req, res) => {
  const date = req.query.date ? String(req.query.date) : undefined
  let rows = readStore().waitingRoom
  if (date) rows = rows.filter((r) => r.date === date)
  res.json(rows)
})

apiRouter.post('/admin/waiting-room', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const restoreId = typeof req.body.id === 'string' ? req.body.id : ''
  const entry = {
    id: restoreId || newId(),
    date: req.body.date,
    line: req.body.line,
    createdAt: req.body.createdAt ?? new Date().toISOString(),
  }
  await updateStore((s) => {
    if (restoreId) {
      s.waitingRoom = s.waitingRoom.filter((w) => w.id !== entry.id)
      clearArchiveEntity(s, 'waiting_room', entry.id)
    }
    s.waitingRoom.unshift(entry)
    if (!restoreId) {
      pushNotification(s, {
        kind: 'waiting_room',
        title: 'Зал ожидания',
        body: `${formatDisplayDate(entry.date)}: ${String(entry.line).slice(0, 100)}`,
        href: notifHref('/admin/waiting-room', entry.id, { date: entry.date }),
        meta: { waitingId: entry.id, date: entry.date },
      })
    }
  })
  broadcast()
  res.status(201).json(entry)
})

apiRouter.patch('/admin/waiting-room/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  let updated
  await updateStore((s) => {
    const row = s.waitingRoom.find((w) => w.id === id)
    if (!row) return
    if (req.body.date != null) row.date = String(req.body.date)
    if (req.body.line != null) row.line = String(req.body.line)
    updated = row
  })
  if (!updated) return res.status(404).json({ error: 'NOT_FOUND' })
  broadcast()
  res.json(updated)
})

apiRouter.delete('/admin/waiting-room/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const actor = archiveActor(req)
  await updateStore((s) => {
    const prev = s.waitingRoom.find((w) => w.id === id)
    if (!prev) return
    pushArchive(s, {
      section: 'waiting_room',
      entityId: prev.id,
      title: formatDisplayDate(prev.date),
      summary: String(prev.line).slice(0, 160),
      payload: prev,
      ...actor,
    })
    s.waitingRoom = s.waitingRoom.filter((w) => w.id !== id)
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.get('/admin/prices/flights', (_req, res) => res.json(readStore().flightPrices))
apiRouter.get('/admin/prices/certificates', (_req, res) => res.json(readStore().certPrices))
apiRouter.get('/admin/promos', (_req, res) => res.json(readStore().promos))

function archiveRemovedPriceRows(
  s: ReturnType<typeof readStore>,
  kind: 'flight_prices' | 'cert_prices',
  prev: PriceRow[],
  next: PriceRow[],
  actor: ReturnType<typeof archiveActor>,
) {
  const nextIds = new Set(next.map((r) => r.id))
  for (const row of prev) {
    if (nextIds.has(row.id)) continue
    pushArchive(s, {
      section: 'prices_promos',
      kind,
      entityId: row.id,
      title: `${row.simulatorSlug} · ${row.durationMin} мин`,
      summary: `${row.priceByn} BYN`,
      payload: row,
      ...actor,
    })
  }
  for (const row of next) {
    clearArchiveEntity(s, 'prices_promos', row.id)
  }
}

apiRouter.put('/admin/prices/flights', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const actor = archiveActor(req)
  const rows = req.body.rows as PriceRow[]
  await updateStore((s) => {
    archiveRemovedPriceRows(s, 'flight_prices', s.flightPrices, rows, actor)
    s.flightPrices = rows
  })
  broadcast()
  res.json(readStore().flightPrices)
})

apiRouter.put('/admin/prices/certificates', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const actor = archiveActor(req)
  const rows = req.body.rows as PriceRow[]
  await updateStore((s) => {
    archiveRemovedPriceRows(s, 'cert_prices', s.certPrices, rows, actor)
    s.certPrices = rows
  })
  broadcast()
  res.json(readStore().certPrices)
})

apiRouter.put('/admin/promos', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const actor = archiveActor(req)
  const rows = req.body.rows as Promo[]
  await updateStore((s) => {
    const nextIds = new Set(rows.map((r) => r.id))
    for (const row of s.promos) {
      if (nextIds.has(row.id)) continue
      pushArchive(s, {
        section: 'prices_promos',
        kind: 'promos',
        entityId: row.id,
        title: row.name,
        summary: `−${row.discountPercent}% · ${row.productType} · ${
          row.indefinite
            ? `${formatDisplayDate(row.startDate)} — бессрочно`
            : `${formatDisplayDate(row.startDate)}–${formatDisplayDate(row.endDate)}`
        }`,
        payload: row,
        ...actor,
      })
    }
    for (const row of rows) clearArchiveEntity(s, 'prices_promos', row.id)
    s.promos = rows
  })
  broadcast()
  res.json(readStore().promos)
})

apiRouter.get('/admin/work-hours', (_req, res) => res.json(readStore().workHours))

apiRouter.post('/admin/work-hours', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const restoreId = typeof req.body.id === 'string' ? req.body.id : ''
  const entry = {
    id: restoreId || newId(),
    line: req.body.line,
    createdAt: req.body.createdAt ?? new Date().toISOString(),
  }
  await updateStore((s) => {
    if (restoreId) {
      s.workHours = s.workHours.filter((w) => w.id !== entry.id)
      clearArchiveEntity(s, 'schedule_settings', entry.id)
    }
    s.workHours.unshift(entry)
  })
  broadcast()
  res.status(201).json(entry)
})

apiRouter.delete('/admin/work-hours/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const actor = archiveActor(req)
  await updateStore((s) => {
    const prev = s.workHours.find((w) => w.id === id)
    if (!prev) return
    pushArchive(s, {
      section: 'schedule_settings',
      kind: 'work_hours',
      entityId: prev.id,
      title: 'Время работы',
      summary: prev.line,
      payload: prev,
      ...actor,
    })
    s.workHours = s.workHours.filter((w) => w.id !== id)
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.get('/admin/pilots', requireRoles('ADMIN', 'MANAGER'), (_req, res) => {
  res.json(readStore().users.filter((u) => u.role === 'PILOT' && u.isActive))
})

apiRouter.get('/admin/accounts', requireRoles('ADMIN'), (_req, res) => {
  res.json(readStore().users)
})

apiRouter.post('/admin/accounts', requireRoles('ADMIN'), async (req, res) => {
  const body = req.body
  const password = String(body.password ?? '').trim()
  if (!password) {
    res.status(400).json({ error: 'PASSWORD_REQUIRED' })
    return
  }
  const role = body.role as UserRole
  const pilotSimulators =
    role === 'PILOT' ? (Array.isArray(body.pilotSimulators) ? body.pilotSimulators : []) : []
  const user = {
    id: typeof body.id === 'string' && body.id ? body.id : newId(),
    login: body.login,
    password,
    fullName: body.fullName,
    phone: body.phone ?? '',
    role,
    isActive: body.isActive ?? true,
    color: body.color ?? '#2563eb',
    pilotSimulators,
  }
  await updateStore((s) => {
    if (s.users.some((u) => u.id === user.id)) {
      return
    }
    clearArchiveEntity(s, 'accounts', user.id)
    s.users.push(user)
  })
  broadcast()
  res.status(201).json(user)
})

apiRouter.patch('/admin/accounts/:id', requireRoles('ADMIN'), async (req, res) => {
  const id = String(req.params.id)
  let updated
  await updateStore((s) => {
    const u = s.users.find((x) => x.id === id)
    if (!u) return
    const body = { ...req.body } as Record<string, unknown>
    const nextPassword = typeof body.password === 'string' ? body.password.trim() : ''
    if (!nextPassword) delete body.password
    else body.password = nextPassword
    if (body.role && body.role !== 'PILOT') body.pilotSimulators = []
    Object.assign(u, body)
    updated = u
  })
  broadcast()
  res.json(updated)
})

apiRouter.delete('/admin/accounts/:id', requireRoles('ADMIN'), async (req, res) => {
  const id = String(req.params.id)
  if (id === req.session!.userId) {
    res.status(400).json({ error: 'CANNOT_DELETE_SELF' })
    return
  }
  const actor = archiveActor(req)
  let removed: User | undefined
  await updateStore((s) => {
    const idx = s.users.findIndex((x) => x.id === id)
    if (idx < 0) return
    removed = s.users[idx]
    pushArchive(s, {
      section: 'accounts',
      entityId: removed.id,
      title: removed.fullName,
      summary: `${removed.login} · ${removed.role}${removed.isActive ? '' : ' · неактивен'}`,
      payload: removed,
      ...actor,
    })
    s.users.splice(idx, 1)
  })
  if (!removed) {
    res.status(404).json({ error: 'NOT_FOUND' })
    return
  }
  broadcast()
  res.json(removed)
})

apiRouter.get('/admin/settings', requireRoles('ADMIN'), (_req, res) => {
  const s = readStore()
  res.json({
    bookingWindowMonths: s.settings.bookingWindowMonths ?? 12,
    bookingGapMin: bookingGapMin(s),
    footerSocialLinks: s.settings.footerSocialLinks ?? {},
  })
})

apiRouter.patch('/admin/settings', requireRoles('ADMIN'), async (req, res) => {
  const body = req.body as {
    bookingWindowMonths?: number
    bookingGapMin?: number
    footerSocialLinks?: Record<string, string>
  }
  await updateStore((s) => {
    if (typeof body.bookingWindowMonths === 'number' && body.bookingWindowMonths >= 1) {
      s.settings.bookingWindowMonths = Math.min(24, Math.floor(body.bookingWindowMonths))
    }
    if (typeof body.bookingGapMin === 'number' && body.bookingGapMin >= 0) {
      s.settings.bookingGapMin = Math.min(120, Math.floor(body.bookingGapMin))
    }
    if (body.footerSocialLinks && typeof body.footerSocialLinks === 'object') {
      const next: Record<string, string> = { ...(s.settings.footerSocialLinks ?? {}) }
      for (const [k, v] of Object.entries(body.footerSocialLinks)) {
        next[k] = String(v ?? '').trim()
      }
      s.settings.footerSocialLinks = next
    }
    pushLog(s, { message: 'Обновлены общие настройки', context: 'settings' })
  })
  broadcast()
  const s = readStore()
  res.json({
    bookingWindowMonths: s.settings.bookingWindowMonths ?? 12,
    bookingGapMin: bookingGapMin(s),
    footerSocialLinks: s.settings.footerSocialLinks ?? {},
  })
})

apiRouter.get('/admin/feedback', requireRoles('ADMIN', 'MANAGER'), (req, res) => {
  const store = readStore()
  const userId = req.session!.userId
  const items = (store.feedbackRequests ?? []).map((f) => {
    const readBy = f.readBy ?? {}
    return {
      ...f,
      readBy,
      read: Boolean(readBy[userId]),
    }
  })
  res.json({
    items,
    unread: items.filter((f) => !f.read).length,
  })
})

apiRouter.post('/admin/feedback/read-all', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const userId = req.session!.userId
  await updateStore((s) => {
    const now = new Date().toISOString()
    for (const f of s.feedbackRequests ?? []) {
      if (!f.readBy) f.readBy = {}
      if (!f.readBy[userId]) f.readBy[userId] = now
    }
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.post('/admin/feedback/:id/read', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const userId = req.session!.userId
  await updateStore((s) => {
    const f = (s.feedbackRequests ?? []).find((x) => x.id === id)
    if (!f) return
    if (!f.readBy) f.readBy = {}
    f.readBy[userId] = new Date().toISOString()
  })
  broadcast()
  res.json({ ok: true })
})

apiRouter.get('/admin/logs', requireRoles('ADMIN'), (_req, res) => {
  res.json(readStore().appLogs ?? [])
})

apiRouter.get('/admin/certificates/next-number', requireRoles('ADMIN', 'MANAGER'), (req, res) => {
  const store = readStore()
  const designColor = defaultDesignColor(
    store,
    String(req.query.simulatorSlug ?? 'boeing-737'),
    String(req.query.designColor ?? ''),
  )
  res.json({
    number: nextCertificateNumber(store, designColor),
    designColor,
    designs: designsForSimulator(storeDesigns(store), String(req.query.simulatorSlug ?? 'boeing-737')),
  })
})

apiRouter.get('/public/certificate-designs', (_req, res) => {
  res.json(storeDesigns(readStore()).filter((d) => d.active !== false))
})

apiRouter.get('/admin/settings/certificate-designs', requireRoles('ADMIN'), (_req, res) => {
  res.json(storeDesigns(readStore()))
})

apiRouter.put('/admin/settings/certificate-designs', requireRoles('ADMIN'), async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : []
  await updateStore((s) => {
    s.certificateDesigns = normalizeCertificateDesigns(rows)
  })
  broadcast()
  res.json(storeDesigns(readStore()))
})

apiRouter.put('/admin/pilot-hours', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const month = String(req.body.month ?? '').trim()
  const rows = Array.isArray(req.body.rows) ? req.body.rows : []
  if (!/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ error: 'MONTH_REQUIRED' })
    return
  }
  // Минуты считаются из записей; сохраняем только комментарии по пилот×тренажёр
  await updateStore((s) => {
    if (!Array.isArray(s.pilotHours)) s.pilotHours = []
    s.pilotHours = s.pilotHours.filter((r) => r.month !== month)
    const nowIso = new Date().toISOString()
    for (const raw of rows) {
      const userId = String(raw.userId ?? '')
      const simulatorSlug =
        raw.simulatorSlug === 'mi-2' ? 'mi-2' : ('boeing-737' as const)
      if (!userId) continue
      const comment = String(raw.comment ?? '').slice(0, 500)
      if (!comment.trim()) continue
      s.pilotHours.push({
        id: typeof raw.id === 'string' && raw.id && !String(raw.id).startsWith('fact-')
          ? raw.id
          : newId(),
        month,
        userId,
        simulatorSlug,
        minutes: 0,
        comment,
        updatedAt: nowIso,
      })
    }
    pushLog(s, { message: `Сохранены комментарии часов пилотов за ${month}`, context: 'pilot-hours' })
  })
  broadcast()
  // Отдаём актуальное GET-представление
  const store = readStore()
  req.query.month = month
  const role = req.session!.role
  const userId = req.session!.userId
  const fact = new Map<string, number>()
  for (const b of store.bookings) {
    if (!b.pilotUserId || !b.date.startsWith(month)) continue
    if (b.status !== 'DONE' && b.status !== 'IN_PROGRESS') continue
    const sim = b.simulatorSlug === 'mi-2' ? 'mi-2' : 'boeing-737'
    const key = `${b.pilotUserId}:${sim}`
    fact.set(key, (fact.get(key) ?? 0) + Math.max(0, Number(b.durationMin) || 0))
  }
  const saved = (store.pilotHours ?? []).filter((r) => r.month === month)
  const byKey = new Map(saved.map((r) => [`${r.userId}:${r.simulatorSlug}`, r]))
  const pilots = store.users.filter((u) => u.role === 'PILOT' && u.isActive)
  const out = []
  for (const p of pilots) {
    if (role === 'PILOT' && p.id !== userId) continue
    for (const sim of ['boeing-737', 'mi-2'] as const) {
      const key = `${p.id}:${sim}`
      const hit = byKey.get(key)
      out.push({
        id: hit?.id ?? `fact-${p.id}-${sim}-${month}`,
        month,
        userId: p.id,
        simulatorSlug: sim,
        minutes: fact.get(key) ?? 0,
        comment: hit?.comment ?? '',
        fromBookings: true,
        updatedAt: hit?.updatedAt ?? nowIsoSafe(),
      })
    }
  }
  res.json(out)
})

function nowIsoSafe() {
  return new Date().toISOString()
}

apiRouter.get('/admin/settings/option-lists', requireRoles('ADMIN'), (_req, res) => {
  res.json(readStore().optionLists)
})

apiRouter.put('/admin/settings/option-lists/:key', requireRoles('ADMIN'), async (req, res) => {
  const key = String(req.params.key)
  const rows = req.body.rows
  await updateStore((s) => {
    if (!s.optionLists) s.optionLists = {}
    ;(s.optionLists as Record<string, unknown>)[key] = Array.isArray(rows) ? rows : []
  })
  broadcast()
  res.json(readStore().optionLists)
})

apiRouter.get('/admin/settings/documents', requireRoles('ADMIN'), (_req, res) => {
  res.json(readStore().documents)
})

apiRouter.patch('/admin/settings/documents/:key', requireRoles('ADMIN'), async (req, res) => {
  const key = String(req.params.key) === 'offer' ? 'agreement' : String(req.params.key)
  let doc
  await updateStore((s) => {
    doc = s.documents.find((d) => d.key === key)
    if (!doc) {
      doc = { key, title: String(req.body?.title ?? key), content: '' }
      s.documents.push(doc)
    }
    if (typeof req.body?.title === 'string' && req.body.title.trim()) {
      doc.title = req.body.title.trim()
    }
    if (typeof req.body?.content === 'string') {
      doc.content = req.body.content
    }
  })
  broadcast()
  res.json(doc)
})

apiRouter.get('/admin/settings/contacts', requireRoles('ADMIN'), (_req, res) => {
  res.json(readStore().contacts)
})

apiRouter.put('/admin/settings/contacts', requireRoles('ADMIN'), async (req, res) => {
  await updateStore((s) => {
    s.contacts = req.body
  })
  broadcast()
  res.json(readStore().contacts)
})

apiRouter.get('/admin/settings/gallery/:slug', requireRoles('ADMIN'), (req, res) => {
  const slug = String(req.params.slug)
  res.json(readStore().gallery[slug] ?? [])
})

apiRouter.post('/admin/settings/gallery/:slug', requireRoles('ADMIN'), async (req, res) => {
  const slug = String(req.params.slug)
  const url = String(req.body.url)
  await updateStore((s) => {
    if (!s.gallery[slug]) s.gallery[slug] = []
    s.gallery[slug].push(url)
  })
  broadcast()
  res.json(readStore().gallery[slug])
})

apiRouter.get('/admin/settings/site-images', requireRoles('ADMIN'), (_req, res) => {
  res.json(readStore().siteImages)
})

apiRouter.put('/admin/settings/site-images', requireRoles('ADMIN'), async (req, res) => {
  const next = normalizeSiteImages(req.body)
  await updateStore((s) => {
    s.siteImages = next
  })
  broadcast()
  res.json(readStore().siteImages)
})

apiRouter.post('/admin/uploads', requireRoles('ADMIN'), (req, res) => {
  try {
    const dataUrl = String(req.body?.dataUrl ?? '')
    if (!dataUrl) {
      res.status(400).json({ error: 'dataUrl обязателен' })
      return
    }
    const saved = saveDataUrlUpload(dataUrl)
    res.status(201).json(saved)
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : 'Ошибка загрузки' })
  }
})

type SeriesPoint = { label: string; value: number; date: string; summary: string }

/** Подпись оси графика: День-Месяц (не Месяц-День). */
function chartDayLabel(dateKey: string): string {
  try {
    const d = parseISO(dateKey)
    return isValid(d) ? format(d, 'dd.MM') : formatDisplayDate(dateKey)
  } catch {
    return formatDisplayDate(dateKey)
  }
}

function emptySeriesPoint(): SeriesPoint {
  const date = localDateKey(new Date())
  return { label: chartDayLabel(date), value: 0, date, summary: 'Нет данных за этот день' }
}

function parseDateKey(raw: unknown): string | undefined {
  const s = String(raw ?? '').trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined
}

function parsePeriodRange(query: { from?: unknown; to?: unknown }): { from?: string; to?: string } {
  const from = parseDateKey(query.from)
  const to = parseDateKey(query.to)
  if (from && to && from > to) return { from: to, to: from }
  return { from, to }
}

function inPeriod(dateKey: string, from?: string, to?: string) {
  if (from && dateKey < from) return false
  if (to && dateKey > to) return false
  return true
}

function eachDateKey(from: string, to: string): string[] {
  const out: string[] = []
  let cursor = from
  while (cursor <= to) {
    out.push(cursor)
    const d = new Date(`${cursor}T12:00:00`)
    d.setDate(d.getDate() + 1)
    cursor = format(d, 'yyyy-MM-dd')
    if (out.length > 800) break
  }
  return out
}

function fillSeriesRange(series: SeriesPoint[], from?: string, to?: string): SeriesPoint[] {
  if (!from || !to) return series.length ? series : [emptySeriesPoint()]
  const byDate = new Map(series.map((p) => [p.date, p]))
  return eachDateKey(from, to).map((date) => {
    const hit = byDate.get(date)
    if (hit) return hit
    return { label: chartDayLabel(date), value: 0, date, summary: 'Нет данных за этот день' }
  })
}

function seriesFromBookings(rows: { date: string; simulatorSlug: string; durationMin: number; paid: boolean; status: string }[]): SeriesPoint[] {
  const byDate = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = byDate.get(row.date) ?? []
    list.push(row)
    byDate.set(row.date, list)
  }
  const series = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, dayRows]) => {
      const b737 = dayRows.filter((r) => r.simulatorSlug === 'boeing-737').length
      const mi2 = dayRows.filter((r) => r.simulatorSlug === 'mi-2').length
      const paid = dayRows.filter((r) => r.paid).length
      const parts = [`${dayRows.length} полёт${dayRows.length === 1 ? '' : dayRows.length < 5 ? 'а' : 'ов'}`]
      if (b737) parts.push(`${b737} Boeing`)
      if (mi2) parts.push(`${mi2} Ми-2`)
      parts.push(`${paid} оплачено`)
      const mins = [...new Set(dayRows.map((r) => r.durationMin))].sort((a, b) => a - b)
      if (mins.length) parts.push(mins.map((m) => `${m} мин`).join(', '))
      return { label: chartDayLabel(date), value: dayRows.length, date, summary: parts.join(' · ') }
    })
  return series.length ? series : [emptySeriesPoint()]
}

function seriesFromCertificates(
  rows: { date: string; simulatorSlug: string; durationMin: number; paymentMethod?: string }[],
): SeriesPoint[] {
  const byDate = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = byDate.get(row.date) ?? []
    list.push(row)
    byDate.set(row.date, list)
  }
  const series = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, dayRows]) => {
      const online = dayRows.filter((r) => r.paymentMethod === 'ONLINE').length
      const offline = dayRows.length - online
      const parts = [
        `${dayRows.length} сертификат${dayRows.length === 1 ? '' : dayRows.length < 5 ? 'а' : 'ов'}`,
      ]
      if (online) parts.push(`${online} на сайте`)
      if (offline) parts.push(`${offline} в офисе`)
      const mins = [...new Set(dayRows.map((r) => r.durationMin))].sort((a, b) => a - b)
      if (mins.length) parts.push(mins.map((m) => `${m} мин`).join(', '))
      return { label: chartDayLabel(date), value: dayRows.length, date, summary: parts.join(' · ') }
    })
  return series.length ? series : [emptySeriesPoint()]
}

function parseSimulatorFilter(raw: unknown): string | undefined {
  if (raw == null || raw === '' || raw === 'all') return undefined
  return String(raw)
}

function parseDurationFilter(raw: unknown): number | undefined {
  if (raw == null || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

apiRouter.get('/admin/analytics/overview', (req, res) => {
  const store = readStore()
  const { from, to } = parsePeriodRange(req.query)
  const confirmed = store.bookings.filter((b) => {
    if (b.status !== 'CONFIRMED' && b.status !== 'DONE') return false
    return inPeriod(b.date, from, to)
  })
  const certs = store.certificates.filter((c) => {
    if (c.status === 'CANCELLED') return false
    const date = c.createdAt ? c.createdAt.slice(0, 10) : c.validFrom
    return inPeriod(date, from, to)
  })
  res.json({
    total: confirmed.length,
    b737: confirmed.filter((b) => b.simulatorSlug === 'boeing-737').length,
    mi2: confirmed.filter((b) => b.simulatorSlug === 'mi-2').length,
    certificates: certs.length,
  })
})

/** Серия + итог по полётам. ?simulator=&durationMin=&from=&to= */
apiRouter.get('/admin/analytics/flights', (req, res) => {
  const store = readStore()
  const slug = parseSimulatorFilter(req.query.simulator)
  const durationMin = parseDurationFilter(req.query.durationMin)
  const { from, to } = parsePeriodRange(req.query)
  const rows = store.bookings.filter((b) => {
    if (b.status === 'CANCELLED' || b.status === 'EXPIRED') return false
    if (slug && b.simulatorSlug !== slug) return false
    if (durationMin != null && b.durationMin !== durationMin) return false
    if (!inPeriod(b.date, from, to)) return false
    return true
  })
  res.json({
    total: rows.length,
    series: fillSeriesRange(seriesFromBookings(rows), from, to),
    from: from ?? null,
    to: to ?? null,
  })
})

/** Серия + итог по сертификатам. ?simulator=&durationMin=&from=&to= */
apiRouter.get('/admin/analytics/certificates', (req, res) => {
  const store = readStore()
  const slug = parseSimulatorFilter(req.query.simulator)
  const durationMin = parseDurationFilter(req.query.durationMin)
  const { from, to } = parsePeriodRange(req.query)
  const rows = store.certificates
    .filter((c) => {
      if (c.status === 'CANCELLED') return false
      if (slug && c.simulatorSlug !== slug) return false
      if (durationMin != null && c.durationMin !== durationMin) return false
      const date = c.createdAt ? c.createdAt.slice(0, 10) : c.validFrom
      return inPeriod(date, from, to)
    })
    .map((c) => ({
      date: c.createdAt ? c.createdAt.slice(0, 10) : c.validFrom,
      simulatorSlug: c.simulatorSlug,
      durationMin: c.durationMin,
      paymentMethod: c.paymentMethod,
    }))
  res.json({
    total: rows.length,
    series: fillSeriesRange(seriesFromCertificates(rows), from, to),
    from: from ?? null,
    to: to ?? null,
  })
})

apiRouter.get('/admin/analytics/series', (req, res) => {
  const store = readStore()
  const slug = parseSimulatorFilter(req.query.simulator)
  const durationMin = parseDurationFilter(req.query.durationMin)
  const { from, to } = parsePeriodRange(req.query)
  const rows = store.bookings.filter((b) => {
    if (b.status === 'CANCELLED' || b.status === 'EXPIRED') return false
    if (slug && b.simulatorSlug !== slug) return false
    if (durationMin != null && b.durationMin !== durationMin) return false
    if (!inPeriod(b.date, from, to)) return false
    return true
  })
  res.json(fillSeriesRange(seriesFromBookings(rows), from, to))
})

apiRouter.post('/admin/demo-data', requireRoles('ADMIN'), async (_req, res) => {
  const store = await fillDemoData()
  broadcast()
  res.json({
    ok: true,
    bookings: store.bookings.length,
    certificates: store.certificates.length,
    staffShifts: store.staffShifts.length,
    bookingGapMin: store.settings.bookingGapMin ?? 15,
  })
})

apiRouter.delete('/admin/demo-data', requireRoles('ADMIN'), async (_req, res) => {
  const { removed } = await clearDemoData()
  broadcast()
  res.json({ ok: true, removed })
})

/** Полная очистка операционных данных (брони, сертификаты, уведомления и т.д.). */
apiRouter.delete('/admin/all-data', requireRoles('ADMIN'), async (_req, res) => {
  const { removed } = await clearAllOperationalData()
  broadcast()
  res.json({ ok: true, removed })
})

/** Эффективные «часы сервера» (с учётом демо-override). */
apiRouter.get('/admin/demo-clock', requireRoles('ADMIN', 'MANAGER', 'PILOT'), (_req, res) => {
  res.json(clockPayload(readStore()))
})

/** Установить / сбросить демо-время (только ADMIN). body: { demoNowIso: string | null } */
apiRouter.put('/admin/demo-clock', requireRoles('ADMIN'), async (req, res) => {
  const raw = req.body?.demoNowIso
  let next: string | null = null
  if (raw != null && String(raw).trim()) {
    const d = new Date(String(raw))
    if (Number.isNaN(d.getTime())) {
      return res.status(400).json({ error: 'Некорректная дата/время', code: 'VALIDATION' })
    }
    next = d.toISOString()
  }
  await updateStore((s) => {
    s.settings.demoNowIso = next
    s.settings.demoNowSetAtIso = next ? new Date().toISOString() : null
    // Сразу прогоняем автозавершение под новое «сейчас»
    autoCompletePastBookings(s)
    // OTP-холд — по реальному времени (не демо-часы)
    const realNowIso = new Date().toISOString()
    for (const b of s.bookings) {
      if (b.status === 'PENDING_CONFIRMATION' && b.holdExpiresAt && b.holdExpiresAt < realNowIso) {
        b.status = 'EXPIRED'
      }
    }
  })
  broadcast()
  res.json(clockPayload(readStore()))
})

apiRouter.get('/admin/maintenance', (_req, res) => {
  const store = readStore()
  const items = listMaintenance(store).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt))
  const blockedDates = Object.entries(store.calendar)
    .filter(([, status]) => status === 'BLOCKED')
    .map(([date]) => date)
    .sort()
  res.json({ items, blockedDates })
})

apiRouter.post('/admin/maintenance', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const date = String(req.body.date ?? req.body.plannedAt?.slice?.(0, 10) ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'DATE_REQUIRED' })
  }
  const simulatorSlug =
    req.body.simulatorSlug === 'boeing-737' || req.body.simulatorSlug === 'mi-2'
      ? req.body.simulatorSlug
      : null
  const startTime = req.body.startTime ? String(req.body.startTime).slice(0, 5) : null
  const endTime = req.body.endTime ? String(req.body.endTime).slice(0, 5) : null
  if ((startTime && !endTime) || (!startTime && endTime)) {
    return res.status(400).json({ error: 'TIME_RANGE_INCOMPLETE' })
  }
  if (startTime && endTime && startTime >= endTime) {
    return res.status(400).json({ error: 'TIME_RANGE_INVALID' })
  }

  const restoreId = typeof req.body.id === 'string' ? req.body.id : ''
  const entry: MaintenanceEntry = {
    id: restoreId || newId(),
    date,
    simulatorSlug,
    startTime,
    endTime,
    notes: String(req.body.notes ?? ''),
    createdAt: req.body.createdAt ?? new Date().toISOString(),
    plannedAt: `${date}T12:00:00.000Z`,
  }

  const archiveSection = parseArchiveSection(
    req.body.archiveSection,
    startTime && endTime && !simulatorSlug ? 'schedule_settings' : 'maintenance',
  )

  await updateStore((s) => {
    if (restoreId) {
      s.maintenance = (s.maintenance ?? []).filter((m) => m.id !== entry.id)
      clearArchiveEntity(s, 'maintenance', entry.id)
      clearArchiveEntity(s, 'schedule_settings', entry.id)
    }
    s.maintenance.unshift(entry)
    // Полный день на все тренажёры → день закрыт в календаре сайта
    if (!simulatorSlug && !startTime && !endTime) {
      s.calendar[date] = 'BLOCKED'
    }
    if (!restoreId) {
      pushNotification(s, {
        kind: 'maintenance',
        title: 'Запланировано ТО',
        body: `${formatMaintenanceLabel(entry)}${entry.notes ? ` — ${entry.notes.slice(0, 80)}` : ''}`,
        href: notifHref(
          archiveSection === 'schedule_settings' ? '/admin/schedule-settings' : '/admin/maintenance',
          entry.id,
        ),
        meta: { maintenanceId: entry.id, date },
      })
      pushLog(s, {
        message: `ТО: ${formatMaintenanceLabel(entry)}`,
        context: 'maintenance',
        meta: { maintenanceId: entry.id, date },
      })
    }
  })
  broadcast()
  res.status(201).json(normalizeMaintenance(entry))
})

/** Блокировка интервала на диапазоне дат — оба тренажёра. */
apiRouter.post('/admin/maintenance/range', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const from = String(req.body.from ?? '').trim()
  const to = String(req.body.to ?? req.body.from ?? '').trim()
  const startTime = String(req.body.startTime ?? '').slice(0, 5)
  const endTime = String(req.body.endTime ?? '').slice(0, 5)
  const notes = String(req.body.notes ?? 'Блокировка интервала')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ error: 'DATE_RANGE_REQUIRED' })
  }
  if (!startTime || !endTime || startTime >= endTime) {
    return res.status(400).json({ error: 'TIME_RANGE_INVALID' })
  }
  if (from > to) {
    return res.status(400).json({ error: 'DATE_RANGE_INVALID' })
  }

  const simRaw = req.body.simulatorSlug
  const simulatorSlug =
    simRaw === 'boeing-737' || simRaw === 'mi-2' ? simRaw : null

  const created: MaintenanceEntry[] = []
  let cursor = from
  const nowIso = new Date().toISOString()
  while (cursor <= to) {
    created.push({
      id: newId(),
      date: cursor,
      simulatorSlug,
      startTime,
      endTime,
      notes,
      createdAt: nowIso,
      plannedAt: `${cursor}T12:00:00.000Z`,
    })
    const d = new Date(`${cursor}T12:00:00`)
    d.setDate(d.getDate() + 1)
    cursor = format(d, 'yyyy-MM-dd')
  }

  await updateStore((s) => {
    for (const entry of created) s.maintenance.unshift(entry)
    pushNotification(s, {
      kind: 'maintenance',
      title: 'Заблокирован интервал',
      body: `${from}–${to} · ${startTime}–${endTime} · ${
        simulatorSlug === 'mi-2' ? 'Ми-2' : simulatorSlug === 'boeing-737' ? 'Boeing 737' : 'оба тренажёра'
      } (${created.length} дн.)`,
      href: '/admin/schedule-settings',
      meta: { from, to, startTime, endTime, count: String(created.length) },
    })
  })
  broadcast()
  res.status(201).json({ items: created.map(normalizeMaintenance) })
})

apiRouter.patch('/admin/maintenance/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const current = listMaintenance(readStore()).find((m) => m.id === id)
  if (!current) return res.status(404).json({ error: 'NOT_FOUND' })

  const date =
    req.body.date != null ? String(req.body.date).trim() : current.date
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'DATE_REQUIRED' })
  }

  const hasSimKey = Object.prototype.hasOwnProperty.call(req.body, 'simulatorSlug')
  const simulatorSlug = hasSimKey
    ? req.body.simulatorSlug === 'boeing-737' || req.body.simulatorSlug === 'mi-2'
      ? req.body.simulatorSlug
      : null
    : (current.simulatorSlug ?? null)

  const hasStart = Object.prototype.hasOwnProperty.call(req.body, 'startTime')
  const hasEnd = Object.prototype.hasOwnProperty.call(req.body, 'endTime')
  const startTime = hasStart
    ? req.body.startTime
      ? String(req.body.startTime).slice(0, 5)
      : null
    : (current.startTime ?? null)
  const endTime = hasEnd
    ? req.body.endTime
      ? String(req.body.endTime).slice(0, 5)
      : null
    : (current.endTime ?? null)

  if ((startTime && !endTime) || (!startTime && endTime)) {
    return res.status(400).json({ error: 'TIME_RANGE_INCOMPLETE' })
  }
  if (startTime && endTime && startTime >= endTime) {
    return res.status(400).json({ error: 'TIME_RANGE_INVALID' })
  }

  const notes =
    req.body.notes != null ? String(req.body.notes) : current.notes

  const next: MaintenanceEntry = {
    ...current,
    date,
    simulatorSlug,
    startTime,
    endTime,
    notes,
    plannedAt: `${date}T12:00:00.000Z`,
  }

  await updateStore((s) => {
    const idx = (s.maintenance ?? []).findIndex((m) => m.id === id)
    if (idx < 0) return
    const prevDate = normalizeMaintenance(s.maintenance[idx]).date
    s.maintenance[idx] = next
    for (const d of new Set([prevDate, next.date])) {
      const stillFullDay = listMaintenance(s).some(
        (m) => m.date === d && !m.simulatorSlug && !m.startTime && !m.endTime,
      )
      if (stillFullDay) s.calendar[d] = 'BLOCKED'
      else if (s.calendar[d] === 'BLOCKED') delete s.calendar[d]
    }
  })
  broadcast()
  res.json(normalizeMaintenance(next))
})

apiRouter.delete('/admin/maintenance/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const actor = archiveActor(req)
  const section = parseArchiveSection(req.query.archiveSection, 'maintenance')
  await updateStore((s) => {
    const prev = listMaintenance(s).find((m) => m.id === id)
    if (!prev) return
    pushArchive(s, {
      section,
      kind: 'maintenance',
      entityId: prev.id,
      title: formatMaintenanceLabel(prev),
      summary: prev.notes || formatMaintenanceLabel(prev),
      payload: prev,
      ...actor,
    })
    s.maintenance = (s.maintenance ?? []).filter((m) => m.id !== id)
    if (prev && !prev.simulatorSlug && !prev.startTime && !prev.endTime) {
      const stillFullDay = listMaintenance(s).some(
        (m) => m.date === prev.date && !m.simulatorSlug && !m.startTime && !m.endTime,
      )
      if (!stillFullDay && s.calendar[prev.date] === 'BLOCKED') {
        delete s.calendar[prev.date]
      }
    }
  })
  broadcast()
  res.json({ ok: true })
})

// --- Архив удалений (админ + менеджер, секции по доступу) ---
apiRouter.get('/admin/archive', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const role = req.session!.role
  await updateStore((s) => {
    purgeExpiredArchive(s)
  })
  const store = readStore()
  const items = listArchiveForRole(store, role)
  const sectionOrder = Object.keys(ARCHIVE_SECTION_META) as ArchiveSectionKey[]
  const sections = sectionOrder
    .filter((key) => canViewArchiveSection(role, key))
    .map((key) => ({
      key,
      title: ARCHIVE_SECTION_META[key].title,
      sourcePath: ARCHIVE_SECTION_META[key].sourcePath,
      items: items.filter((e) => e.section === key),
    }))
  res.json({
    retentionDays: 30,
    sections,
    total: items.length,
  })
})

apiRouter.post('/admin/archive/:id/restore', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const role = req.session!.role
  const store = readStore()
  purgeExpiredArchive(store)
  const entry = (store.archive ?? []).find((e) => e.id === id)
  if (!entry) return res.status(404).json({ error: 'NOT_FOUND' })
  if (!canViewArchiveSection(role, entry.section as ArchiveSectionKey)) {
    return res.status(403).json({ error: 'Forbidden' })
  }

  let error: string | undefined
  await updateStore((s) => {
    const payload = entry.payload as Record<string, unknown>
    const entityId = entry.entityId

    const exists = (arr: { id: string }[]) => arr.some((x) => x.id === entityId)

    switch (entry.section) {
      case 'bookings': {
        if (exists(s.bookings)) {
          error = 'ALREADY_EXISTS'
          return
        }
        s.bookings.push(payload as unknown as Booking)
        break
      }
      case 'certificates': {
        if (exists(s.certificates)) {
          error = 'ALREADY_EXISTS'
          return
        }
        s.certificates.unshift(payload as unknown as Certificate)
        break
      }
      case 'waiting_room': {
        if (exists(s.waitingRoom)) {
          error = 'ALREADY_EXISTS'
          return
        }
        s.waitingRoom.unshift(payload as unknown as WaitingEntry)
        break
      }
      case 'staff_shifts': {
        if (exists(s.staffShifts)) {
          error = 'ALREADY_EXISTS'
          return
        }
        const { userName: _u, ...shift } = payload as StaffShift & { userName?: string }
        s.staffShifts.push(shift)
        break
      }
      case 'maintenance':
      case 'schedule_settings': {
        if (entry.kind === 'work_hours') {
          if (exists(s.workHours)) {
            error = 'ALREADY_EXISTS'
            return
          }
          s.workHours.unshift(payload as unknown as WorkHourEntry)
        } else {
          if (exists(s.maintenance ?? [])) {
            error = 'ALREADY_EXISTS'
            return
          }
          const m = normalizeMaintenance(payload as unknown as MaintenanceEntry)
          s.maintenance.unshift(m)
          if (!m.simulatorSlug && !m.startTime && !m.endTime) {
            s.calendar[m.date] = 'BLOCKED'
          }
        }
        break
      }
      case 'accounts': {
        if (role !== 'ADMIN') {
          error = 'Forbidden'
          return
        }
        if (exists(s.users)) {
          error = 'ALREADY_EXISTS'
          return
        }
        s.users.push(payload as unknown as User)
        break
      }
      case 'prices_promos': {
        if (entry.kind === 'flight_prices') {
          if (exists(s.flightPrices)) {
            error = 'ALREADY_EXISTS'
            return
          }
          s.flightPrices.push(payload as unknown as PriceRow)
        } else if (entry.kind === 'cert_prices') {
          if (exists(s.certPrices)) {
            error = 'ALREADY_EXISTS'
            return
          }
          s.certPrices.push(payload as unknown as PriceRow)
        } else if (entry.kind === 'promos') {
          if (exists(s.promos)) {
            error = 'ALREADY_EXISTS'
            return
          }
          s.promos.push(payload as unknown as Promo)
        }
        break
      }
      default:
        error = 'UNKNOWN_SECTION'
        return
    }

    s.archive = (s.archive ?? []).filter((e) => e.id !== id)
  })

  if (error === 'Forbidden') return res.status(403).json({ error })
  if (error === 'ALREADY_EXISTS') return res.status(409).json({ error })
  if (error) return res.status(400).json({ error })

  broadcast()
  res.json({ ok: true })
})

apiRouter.delete('/admin/archive/:id', requireRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const id = String(req.params.id)
  const role = req.session!.role
  const store = readStore()
  const entry = (store.archive ?? []).find((e) => e.id === id)
  if (!entry) return res.status(404).json({ error: 'NOT_FOUND' })
  if (!canViewArchiveSection(role, entry.section as ArchiveSectionKey)) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  await updateStore((s) => {
    s.archive = (s.archive ?? []).filter((e) => e.id !== id)
  })
  broadcast()
  res.json({ ok: true })
})

function subMonthsSafe(d: Date, n: number) {
  return new Date(d.getFullYear(), d.getMonth() - n, d.getDate())
}

function addMonthsSafe(d: Date, n: number) {
  return new Date(d.getFullYear(), d.getMonth() + n, d.getDate())
}

// Expire stale holds + complete past IN_PROGRESS → DONE (учитывает демо-часы)
setInterval(() => {
  void (async () => {
    let changed = false
    await updateStore((s) => {
      const realNow = new Date().toISOString()
      for (const b of s.bookings) {
        if (b.status === 'PENDING_CONFIRMATION' && b.holdExpiresAt && b.holdExpiresAt < realNow) {
          b.status = 'EXPIRED'
          changed = true
        }
      }
      const beforeStatuses = s.bookings.map((b) => `${b.id}:${b.status}`).join('|')
      autoCompletePastBookings(s)
      const afterStatuses = s.bookings.map((b) => `${b.id}:${b.status}`).join('|')
      if (afterStatuses !== beforeStatuses) changed = true
    })
    if (changed) broadcast()
  })()
}, 30_000)
