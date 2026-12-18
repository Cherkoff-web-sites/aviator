/**
 * Excel (Boeing_737 / Mi_2) → JSON выгрузки записей дашборда.
 * Usage:
 *   node scripts/build-bookings-from-xlsx.mjs [path-to.xlsx] [out.json]
 */
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

const __dir = dirname(fileURLToPath(import.meta.url))
const xlsxPath = resolve(
  process.argv[2] || join(__dir, '../../../записи 2024-2027.xlsx'),
)
const outPath = resolve(
  process.argv[3] || join(__dir, '../../../bookings-from-calendar.json'),
)

const SHEETS = {
  Boeing_737: 'boeing-737',
  Mi_2: 'mi-2',
}

/** Гибкий BY/международный телефон в заголовке (пробелы/дефисы между цифрами). */
const PHONE_RE =
  /(\+?375(?:[\s\-]?\d){9}|\+?\d{10,15}|80(?:[\s\-]?\d){9})/
const SKIP_TITLE_RE = /^\s*нет\s+записи\s*$/i
const PAID_RE = /оплачен/i
const CANCEL_RE = /отмен/i
const BIRTHDAY_RE = /(?:^|[\s(])др(?:\b|[)\s\-–—%]|\d)|день\s*рожд/i

function excelSerialToIsoDate(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  const whole = Math.floor(n)
  const ms = Date.UTC(1899, 11, 30) + whole * 86400000
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

function excelSerialToTime(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  const frac = n - Math.floor(n)
  if (frac === 0 && n >= 1) return null
  let totalMins = Math.round(frac * 24 * 60)
  if (totalMins === 24 * 60) totalMins = 0
  return `${String(Math.floor(totalMins / 60) % 24).padStart(2, '0')}:${String(totalMins % 60).padStart(2, '0')}`
}

function parseRuDate(s) {
  if (typeof s === 'number') return excelSerialToIsoDate(s)
  const t = String(s ?? '').trim()
  if (!t) return null
  if (/^\d+(\.\d+)?$/.test(t)) return excelSerialToIsoDate(Number(t))
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(t)
  if (!m) return null
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
}

function parseTime(s) {
  if (typeof s === 'number') {
    if (s < 1) return excelSerialToTime(s)
    return excelSerialToTime(s) || excelSerialToTime(s - Math.floor(s))
  }
  const t = String(s ?? '').trim()
  if (!t) return null
  if (/^\d+(\.\d+)?$/.test(t)) {
    const n = Number(t)
    if (n < 1) return excelSerialToTime(n)
    return excelSerialToTime(n - Math.floor(n))
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(t)
  if (!m) return null
  return `${m[1].padStart(2, '0')}:${m[2]}`
}

function minutesBetween(start, end, startDate, endDate) {
  if (!start || !end) return null
  const [sh, sm] = start.split(':').map(Number)
  const [eh, em] = end.split(':').map(Number)
  let mins = eh * 60 + em - (sh * 60 + sm)
  if (startDate && endDate && endDate > startDate && mins <= 0) mins += 24 * 60
  if (mins <= 0) mins += 24 * 60
  return mins
}

function normalizePhone(raw) {
  let phone = String(raw ?? '').replace(/[^\d+]/g, '')
  if (!phone) return ''
  if (phone.startsWith('80') && phone.length >= 11) phone = `+375${phone.slice(2)}`
  else if (phone.startsWith('375') && !phone.startsWith('+')) phone = `+${phone}`
  return phone
}

function splitTitle(title) {
  const raw = String(title ?? '').trim()
  const phoneMatch = raw.match(PHONE_RE)
  let phone = ''
  let name = raw
  if (phoneMatch) {
    phone = normalizePhone(phoneMatch[1])
    name = raw
      .replace(phoneMatch[0], ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/^[\s\-–—|,;:]+|[\s\-–—|,;:]+$/g, '')
      .trim()
  }
  return { name: name || raw || 'Без имени', phone }
}

function todayKeyLocal() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** @type {Map<string, object>} */
const bySlot = new Map()

function mergeIntoSlot(slotKey, next) {
  const prev = bySlot.get(slotKey)
  if (!prev) {
    bySlot.set(slotKey, next)
    return
  }
  // Сдвоенная запись: "Имя1 + Имя2"
  const names = new Set(
    String(prev.name)
      .split(/\s*\+\s*/)
      .map((s) => s.trim())
      .filter(Boolean),
  )
  for (const part of String(next.name)
    .split(/\s*\+\s*/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    names.add(part)
  }
  prev.name = [...names].join(' + ')

  const phones = new Set(
    [prev.phone, next.phone]
      .flatMap((p) => String(p || '').split(/\s*\/\s*/))
      .map((s) => s.trim())
      .filter(Boolean),
  )
  prev.phone = [...phones].join(' / ')

  const comments = [prev.comment, next.comment].filter(Boolean)
  prev.comment = comments.join('\n---\n')
  prev.paid = prev.paid || next.paid
  prev.isBirthdayPromo = prev.isBirthdayPromo || next.isBirthdayPromo
  if (prev.status !== 'CANCELLED' && next.status === 'CANCELLED') {
    // если хоть одна не отменена — оставляем активную логику по дате
  } else if (prev.status === 'CANCELLED' && next.status !== 'CANCELLED') {
    prev.status = next.status
  }
  // длительность — максимум из двух (на всякий)
  if (next.durationMin > prev.durationMin) {
    prev.durationMin = next.durationMin
    prev.endTime = next.endTime
  }
}

function ingestSheet(wb, sheetName, simulatorSlug, today) {
  const ws = wb.Sheets[sheetName]
  if (!ws) {
    console.warn(`Лист ${sheetName} не найден`)
    return { ok: 0, skipped: 0 }
  }
  const rows = XLSX.utils.sheet_to_json(ws, { defval: '', raw: true })
  let ok = 0
  let skipped = 0
  const nowIso = new Date().toISOString()

  for (const r of rows) {
    const title = String(r['Заголовок'] ?? '').trim()
    const desc = String(r['Описание'] ?? '').trim()
    const allDay = String(r['Весь день'] ?? '').trim()

    if (!title || SKIP_TITLE_RE.test(title) || /^да$/i.test(allDay)) {
      skipped++
      continue
    }

    const date = parseRuDate(r['Дата начала'])
    const endDate = parseRuDate(r['Дата конца'])
    const startTime = parseTime(r['Время начала'])
    const endTime = parseTime(r['Время конца'])
    if (!date || !startTime || !endTime) {
      skipped++
      continue
    }

    const durationMin = minutesBetween(startTime, endTime, date, endDate)
    if (!durationMin || durationMin > 24 * 60) {
      skipped++
      continue
    }

    const { name, phone } = splitTitle(title)
    const cancelled = CANCEL_RE.test(title) || CANCEL_RE.test(desc)
    const paid = PAID_RE.test(title) || PAID_RE.test(desc)
    const isBirthdayPromo = BIRTHDAY_RE.test(title) || BIRTHDAY_RE.test(desc)

    let status = 'WAITING'
    if (cancelled) status = 'CANCELLED'
    else if (date < today) status = 'DONE'

    const commentParts = []
    if (desc) commentParts.push(desc)
    // исходный заголовок — если имя сильно почистили
    if (title && title !== name && title !== `${name} ${phone}`.trim()) {
      commentParts.push(`Календарь: ${title}`)
    }

    const booking = {
      id: randomUUID(),
      date,
      startTime,
      endTime,
      durationMin,
      simulatorSlug,
      name,
      phone,
      email: '',
      status,
      paid,
      paymentMethod: 'OFFLINE',
      comment: commentParts.join('\n'),
      isBirthdayPromo,
      createdAt: nowIso,
      updatedAt: nowIso,
    }

    const slotKey = `${simulatorSlug}|${date}|${startTime}`
    mergeIntoSlot(slotKey, booking)
    ok++
  }

  return { ok, skipped }
}

const wb = XLSX.readFile(xlsxPath)
const today = todayKeyLocal()
let totalOk = 0
let totalSkipped = 0
for (const [sheet, slug] of Object.entries(SHEETS)) {
  const { ok, skipped } = ingestSheet(wb, sheet, slug, today)
  totalOk += ok
  totalSkipped += skipped
  console.log(`${sheet}: ingested≈${ok}, skipped≈${skipped}`)
}

const bookings = [...bySlot.values()].sort(
  (a, b) =>
    a.date.localeCompare(b.date) ||
    a.startTime.localeCompare(b.startTime) ||
    a.simulatorSlug.localeCompare(b.simulatorSlug),
)

const payload = {
  version: 1,
  kind: 'aviator-bookings',
  exportedAt: new Date().toISOString(),
  source: 'google-calendar-xlsx',
  sourceFile: xlsxPath,
  bookings,
}

writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')
console.log('')
console.log(`Строк Excel (учтено): ${totalOk}, пропусков: ${totalSkipped}`)
console.log(`Уникальных слотов (после слияния дублей): ${bookings.length}`)
console.log(`JSON → ${outPath}`)
