import XLSX from 'xlsx'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))
const xlsxPath =
  process.argv[2] ||
  join(__dir, '../../../записи 2024-2027.xlsx')

const SHEETS = {
  Boeing_737: 'boeing-737',
  Mi_2: 'mi-2',
}

// BY: +375XXXXXXXXX / 375… / 80XXXXXXXXX; иначе общий +цифры
const PHONE_RE =
  /(\+375[\s\-]?\d{2}[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}|\+?\d{10,15}|80\s?\d{2}\s?\d{3}\s?\d{2}\s?\d{2})/
const SKIP_TITLE_RE = /^\s*нет\s+записи\s*$/i
const PAID_RE = /оплачен/i
const BIRTHDAY_RE = /(?:^|[\s(])др(?:\b|[)\s\-–—%]|\d)|день\s*рожд/i

/** Excel serial date (дни с 1899-12-30) → yyyy-MM-dd */
function excelSerialToIsoDate(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  const whole = Math.floor(n)
  // Excel epoch: 1899-12-30 UTC
  const ms = Date.UTC(1899, 11, 30) + whole * 86400000
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function excelSerialToTime(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  const frac = n - Math.floor(n)
  // если пришло целое число дней без дроби — не время
  if (frac === 0 && n >= 1) return null
  let totalMins = Math.round(frac * 24 * 60)
  if (totalMins === 24 * 60) totalMins = 0
  const hh = String(Math.floor(totalMins / 60) % 24).padStart(2, '0')
  const mm = String(totalMins % 60).padStart(2, '0')
  return `${hh}:${mm}`
}

function parseRuDate(s) {
  if (typeof s === 'number') return excelSerialToIsoDate(s)
  const t = String(s ?? '').trim()
  if (!t) return null
  // число строкой из Excel
  if (/^\d+(\.\d+)?$/.test(t)) return excelSerialToIsoDate(Number(t))
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(t)
  if (!m) return null
  const dd = m[1].padStart(2, '0')
  const mm = m[2].padStart(2, '0')
  return `${m[3]}-${mm}-${dd}`
}

function parseTime(s) {
  if (typeof s === 'number') {
    // время как доля дня, либо дата+время serial
    if (s < 1) return excelSerialToTime(s)
    return excelSerialToTime(s) || excelSerialToTime(s - Math.floor(s))
  }
  const t = String(s ?? '').trim()
  if (!t) return null
  if (/^\d+(\.\d+)?$/.test(t)) {
    const n = Number(t)
    if (n < 1) return excelSerialToTime(n)
    // "18:00" иногда уезжает как serial целиком
    const asTime = excelSerialToTime(n)
    if (asTime && asTime !== '00:00') return asTime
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

function splitTitle(title) {
  const raw = String(title ?? '').trim()
  const phoneMatch = raw.match(PHONE_RE)
  let phone = ''
  let name = raw
  if (phoneMatch) {
    phone = phoneMatch[1].replace(/[^\d+]/g, '')
    if (phone.startsWith('375') && !phone.startsWith('+')) phone = `+${phone}`
    name = raw.replace(phoneMatch[0], ' ').replace(/\s{2,}/g, ' ').trim()
  }
  name = name.replace(/^[\s\-–—|,;:]+|[\s\-–—|,;:]+$/g, '').trim()
  return { name, phone }
}

function analyzeSheet(wb, sheetName, simulatorSlug) {
  const ws = wb.Sheets[sheetName]
  if (!ws) return { error: `Лист «${sheetName}» не найден` }
  // raw:true — даты/время как Excel serial (в файле так и лежит)
  const rows = XLSX.utils.sheet_to_json(ws, { defval: '', raw: true })
  const stats = {
    sheet: sheetName,
    simulatorSlug,
    totalRows: rows.length,
    ok: 0,
    skippedNoBooking: 0,
    skippedAllDay: 0,
    skippedBadDate: 0,
    skippedBadTime: 0,
    skippedEmptyTitle: 0,
    withPhone: 0,
    withoutPhone: 0,
    paidHint: 0,
    birthdayHint: 0,
    durations: {},
    yearCounts: {},
    samplesOk: [],
    samplesProblem: [],
    duplicates: [],
  }
  const seen = new Map()

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const title = String(r['Заголовок'] ?? r['Title'] ?? '').trim()
    const desc = String(r['Описание'] ?? r['Description'] ?? '').trim()
    const allDay = String(r['Весь день'] ?? '').trim()
    const startDateRaw = r['Дата начала'] ?? r['Start Date']
    const endDateRaw = r['Дата конца'] ?? r['End Date']
    const startTimeRaw = r['Время начала'] ?? r['Start Time']
    const endTimeRaw = r['Время конца'] ?? r['End Time']
    const rowNo = i + 2

    if (!title || SKIP_TITLE_RE.test(title)) {
      stats.skippedNoBooking++
      continue
    }
    if (/^да$/i.test(allDay)) {
      stats.skippedAllDay++
      if (stats.samplesProblem.length < 8) {
        stats.samplesProblem.push({ rowNo, reason: 'весь день', title })
      }
      continue
    }

    const date = parseRuDate(startDateRaw)
    const endDate = parseRuDate(endDateRaw)
    const startTime = parseTime(startTimeRaw)
    const endTime = parseTime(endTimeRaw)

    if (!date) {
      stats.skippedBadDate++
      if (stats.samplesProblem.length < 12) {
        stats.samplesProblem.push({ rowNo, reason: 'дата', title, startDateRaw })
      }
      continue
    }
    if (!startTime || !endTime) {
      stats.skippedBadTime++
      if (stats.samplesProblem.length < 12) {
        stats.samplesProblem.push({
          rowNo,
          reason: 'время',
          title,
          startTimeRaw,
          endTimeRaw,
        })
      }
      continue
    }

    const durationMin = minutesBetween(startTime, endTime, date, endDate)
    if (!durationMin || durationMin > 12 * 60) {
      stats.skippedBadTime++
      if (stats.samplesProblem.length < 12) {
        stats.samplesProblem.push({
          rowNo,
          reason: 'длительность',
          title,
          startTime,
          endTime,
          durationMin,
        })
      }
      continue
    }

    const { name, phone } = splitTitle(title)
    if (!name) {
      stats.skippedEmptyTitle++
      continue
    }

    const key = `${simulatorSlug}|${date}|${startTime}`
    if (seen.has(key)) {
      stats.duplicates.push({
        rowNo,
        prevRow: seen.get(key),
        key,
        title,
      })
    } else {
      seen.set(key, rowNo)
    }

    stats.ok++
    if (phone) stats.withPhone++
    else stats.withoutPhone++
    if (PAID_RE.test(title) || PAID_RE.test(desc)) stats.paidHint++
    if (BIRTHDAY_RE.test(title) || BIRTHDAY_RE.test(desc)) stats.birthdayHint++

    const year = date.slice(0, 4)
    stats.yearCounts[year] = (stats.yearCounts[year] || 0) + 1
    stats.durations[durationMin] = (stats.durations[durationMin] || 0) + 1

    if (stats.samplesOk.length < 5) {
      stats.samplesOk.push({
        rowNo,
        date,
        startTime,
        endTime,
        durationMin,
        name,
        phone: phone || '—',
        paid: PAID_RE.test(title) || PAID_RE.test(desc),
        comment: desc.slice(0, 80),
      })
    }
  }

  return stats
}

const wb = XLSX.readFile(xlsxPath)
console.log('Файл:', xlsxPath)
console.log('Листы:', wb.SheetNames.join(', '))
console.log('')

for (const [sheetName, slug] of Object.entries(SHEETS)) {
  const s = analyzeSheet(wb, sheetName, slug)
  if (s.error) {
    console.log(s.error)
    continue
  }
  console.log(`=== ${s.sheet} → ${s.simulatorSlug} ===`)
  console.log(`Всего строк: ${s.totalRows}`)
  console.log(`OK к импорту: ${s.ok}`)
  console.log(
    `Пропуск: нет записи=${s.skippedNoBooking}, весь день=${s.skippedAllDay}, дата=${s.skippedBadDate}, время=${s.skippedBadTime}, пустое имя=${s.skippedEmptyTitle}`,
  )
  console.log(`С телефоном: ${s.withPhone}, без: ${s.withoutPhone}`)
  console.log(`Подсказка ОПЛАЧЕН: ${s.paidHint}, ДР: ${s.birthdayHint}`)
  console.log(`Дубли слота: ${s.duplicates.length}`)
  console.log('По годам:', s.yearCounts)
  console.log('Длительности (мин → кол-во):', s.durations)
  console.log('Примеры OK:', JSON.stringify(s.samplesOk, null, 2))
  if (s.samplesProblem.length) {
    console.log('Примеры проблем:', JSON.stringify(s.samplesProblem, null, 2))
  }
  if (s.duplicates.length) {
    console.log('Первые дубли:', JSON.stringify(s.duplicates.slice(0, 8), null, 2))
  }
  console.log('')
}
