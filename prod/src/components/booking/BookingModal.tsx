import * as Dialog from '@radix-ui/react-dialog'
import { format, isWeekend } from 'date-fns'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DayPicker, DayFlag, SelectionState, UI } from 'react-day-picker'
import { ru as ruRdp } from 'react-day-picker/locale'
import 'react-day-picker/style.css'

import type { BookingOpenPayload, BookingSimulatorSlug } from '../../contexts/BookingModalContext'
import { useBookingModal } from '../../contexts/BookingModalContext'
import { useGiftCertificateModal } from '../../contexts/GiftCertificateModalContext'
import { ApiError, apiFetch, type ApiPriceRow, type ApiPromo } from '../../lib/api'
import {
  isPromoUsableToday,
  promoAppliesToSimulator,
  promoByType,
} from '../../lib/promos'
import { formatAdminDate } from '../../lib/admin-date'
import { useStoreSocket } from '../../hooks/useLiveData'
import { usePublicOptionLists } from '../../hooks/usePublicOptionLists'
import { usePublicSettings } from '../../hooks/usePublicSettings'
import { useCertificateDesigns } from '../../hooks/useCertificateDesigns'
import { phoneToTelHref, usePublicContacts } from '../../hooks/usePublicContacts'
import { useServerNow } from '../../contexts/ServerClockContext'
import { moscowCalendarDate } from '../../lib/moscow-time'
import {
  clearBookingDraft,
  clearBookingOtpPending,
  loadBookingDraft,
  loadBookingOtpPending,
  saveBookingDraft,
  saveBookingOtpPending,
  type BookingOtpPending,
} from '../../lib/modalDrafts'
import {
  sanitizeCertificateDigitsInput,
  sanitizeEmailInput,
  sanitizeNoteInput,
  sanitizeOtpDigitInput,
  sanitizePersonNameInput,
  sanitizePhoneInput,
  isCertificateNumberInputValid,
} from '../../lib/fieldInput'
import {
  allDesignOptions,
  buildCertificateNumber,
  maxDigitsForCode,
  parseCertificateParts,
} from '../../lib/certificate-design'
import {
  computeBookingPriceByn,
  describeBookingDateTimeProblem,
  findFirstBookableDate,
  getBaseFlightPrice,
  isBookingDateDisabled,
  isBirthdayInputValid,
  isEmailValid,
  isHappyHourTime,
  isPersonNameValid,
  isPhoneValid,
  isSlotClosedByMaintenance,
  isTimeSlotPast,
  parseBirthdayDdMm,
  type CalendarStatus,
  type CertValidity,
  type PublicMaintenance,
} from '../../lib/pricing'
import {
  buildComboCandidateStarts,
  buildPackedStartSlots,
  resolveComboOrder,
  type BookingTimeSlot,
  type BusyInterval,
} from './bookingTimeSlots'
import {
  clampDurationForSimulator,
  type FlightDurationMin,
} from '../../lib/flight-durations'
import {
  clampDurationChoice,
  durationChoicesFromList,
  filterDurationChoicesForSimulator,
  labelForOption,
  simulatorChoicesFromList,
} from '../../lib/option-list-utils'

function defaultAircraftFromSlug(slug: BookingSimulatorSlug | null | undefined): 'boeing-737' | 'mi-2' {
  if (slug === 'mi-2') return 'mi-2'
  return 'boeing-737'
}

function formatSlotDisplay(date: Date, time: BookingTimeSlot) {
  const datePart = formatAdminDate(date)
  return `${datePart}, ${time} Мск`
}

function formatFooterSummary(date: Date, time: BookingTimeSlot) {
  return `${formatAdminDate(date)}, ${time}`
}

function Pill({
  selected,
  children,
  className = '',
  onClick,
  type = 'button',
  disabled = false,
}: {
  selected: boolean
  children: React.ReactNode
  className?: string
  onClick?: () => void
  type?: 'button' | 'submit'
  disabled?: boolean
}) {
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={() => {
        if (disabled) return
        onClick?.()
      }}
      className={[
        'rounded-full border px-4 py-2.5 text-center text-[13px] font-semibold uppercase tracking-wide transition-colors min-[990px]:px-5 min-[990px]:py-3 min-[990px]:text-[14px]',
        disabled ? 'cursor-not-allowed opacity-55' : '',
        selected
          ? 'border-[#0075FF] bg-white text-[#0075FF]'
          : 'border-[#d1d5db] bg-[#f0f1f3] text-[#002D62] hover:border-[#0075FF]/40',
        className,
      ].join(' ')}
    >
      {children}
    </button>
  )
}

function SwitchRow({
  label,
  checked,
  onChange,
  disabled = false,
  title,
}: {
  label: string
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
  title?: string
}) {
  return (
    <div
      className={['flex items-center justify-between gap-3', disabled ? 'opacity-50' : ''].join(
        ' ',
      )}
      title={title}
    >
      <span className="text-[14px] font-semibold leading-snug text-[#002D62] min-[990px]:text-[15px]">
        {label}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-disabled={disabled}
        disabled={disabled}
        onClick={() => {
          if (disabled) return
          onChange(!checked)
        }}
        className={[
          'relative h-7 w-12 shrink-0 rounded-full transition-colors',
          disabled ? 'cursor-not-allowed' : '',
          checked ? 'bg-[#0075FF]' : 'bg-[#c5cad1]',
        ].join(' ')}
      >
        <span
          className={[
            'absolute left-0.5 top-0.5 h-6 w-6 rounded-full bg-white shadow-sm transition-transform',
            checked ? 'translate-x-[22px]' : 'translate-x-0',
          ].join(' ')}
        />
      </button>
    </div>
  )
}

function inputClass(invalid = false) {
  return [
    'w-full rounded-lg border bg-[#f0f1f3] px-3 py-2.5 text-[14px] font-medium text-[#002D62]',
    'placeholder:text-[#8b95a8] outline-none focus:ring-1',
    'min-[990px]:px-4 min-[990px]:py-3 min-[990px]:text-[15px]',
    invalid
      ? 'border-red-500 focus:border-red-500 focus:ring-red-500/30'
      : 'border-[#d1d5db] focus:border-[#0075FF] focus:ring-[#0075FF]/30',
  ].join(' ')
}

function labelClass() {
  return 'mb-1.5 block text-[13px] font-semibold text-[#002D62] min-[990px]:text-[14px]'
}

function CalendarFieldIcon() {
  return (
    <svg
      className="h-5 w-5 shrink-0 text-[#002D62]"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden
    >
      <rect x="3" y="5" width="18" height="16" rx="2" stroke="currentColor" strokeWidth="1.75" />
      <path
        d="M3 10h18M8 3v4M16 3v4"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  )
}

function calendarFieldShellClass(invalid = false) {
  return [
    'flex w-full items-center justify-between gap-2 rounded-lg border bg-[#f0f1f3] px-3 py-2.5 text-left min-[990px]:px-4 min-[990px]:py-3',
    invalid ? 'border-red-500' : 'border-[#d1d5db]',
  ].join(' ')
}

function SwitchReveal({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <div
      className={[
        'grid transition-[grid-template-rows,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
        open ? 'grid-rows-[1fr] opacity-100' : 'pointer-events-none grid-rows-[0fr] opacity-0',
      ].join(' ')}
      aria-hidden={!open}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={[
            'flex flex-col gap-2 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
            open ? 'translate-y-0' : '-translate-y-1',
          ].join(' ')}
        >
          {children}
        </div>
      </div>
    </div>
  )
}

function PromoTip({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-[#eceef2] px-3 py-2.5 text-[13px] font-medium leading-relaxed text-[#5a6578] min-[990px]:px-4 min-[990px]:py-3 min-[990px]:text-[14px]">
      {children}
    </div>
  )
}

function applyOpenPayload(
  payload: BookingOpenPayload | null,
  durationRows?: Parameters<typeof clampDurationForSimulator>[2],
): {
  aircraft: 'boeing-737' | 'mi-2'
  durationMin: FlightDurationMin
  pageSlug: BookingSimulatorSlug | null
} {
  const pageSlug = payload?.simulatorSlug ?? null
  const aircraft = defaultAircraftFromSlug(pageSlug)
  const durationRaw = payload?.durationMin
  const durationMin = clampDurationForSimulator(
    aircraft,
    typeof durationRaw === 'number' && durationRaw > 0 ? durationRaw : 30,
    durationRows,
  )
  return { aircraft, durationMin, pageSlug }
}

type WizardStep = 'form' | 'otp' | 'otp-failed' | 'success'

const OTP_EMPTY = () => ['', '', '', '', '', '']

/** Нестираемая метка акции для менеджеров в примечании. */
const HAPPY_HOURS_NOTE_TAG = '«Счастливые часы»'

const NOTE_PLACEHOLDER = 'Промокод или просьба (например: Счастливые часы)'

/** Промокод «Счастливые часы» — целиком введено (с кавычками/без). */
const HAPPY_HOURS_PROMO_RE =
  /(?:^|[\s,.;:!?\-—–(/])[«"']?\s*сч[аa]стлив(?:ые|ый)?\s+час(?:ы|ов)?\s*[»"']?(?=$|[\s,.;:!?)\-—–])/giu

function composeBookingComment(userNote: string, happyHoursOnly: boolean) {
  const user = userNote.trim()
  if (!happyHoursOnly) return user
  return user ? `${HAPPY_HOURS_NOTE_TAG}. ${user}` : HAPPY_HOURS_NOTE_TAG
}

/** Вырезать промокод из примечания, если фраза набрана полностью. */
function extractHappyHoursPromoCode(raw: string): { matched: boolean; rest: string } {
  const text = String(raw ?? '')
  // Точное совпадение всей строки
  const alone = text
    .trim()
    .replace(/^[«"']+|[»"']+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
  if (/^сч[аa]стлив(?:ые|ый)?\s+час(?:ы|ов)?$/iu.test(alone)) {
    return { matched: true, rest: '' }
  }
  HAPPY_HOURS_PROMO_RE.lastIndex = 0
  if (!HAPPY_HOURS_PROMO_RE.test(text)) {
    return { matched: false, rest: text }
  }
  HAPPY_HOURS_PROMO_RE.lastIndex = 0
  const rest = text
    .replace(HAPPY_HOURS_PROMO_RE, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;:!?\-—–]+|[\s,.;:!?\-—–]+$/g, '')
    .trim()
  return { matched: true, rest }
}

function formatOtpCountdown(msLeft: number) {
  const totalSec = Math.max(0, Math.ceil(msLeft / 1000))
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function otpStepFromPending(pending: BookingOtpPending | null): WizardStep | null {
  if (!pending?.bookingId || !pending.holdExpiresAt) return null
  if (Date.now() >= new Date(pending.holdExpiresAt).getTime()) return 'otp-failed'
  return 'otp'
}

function parseDraftDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

function timeToMinsLocal(t: string): number {
  const [h, m] = t.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

function slotOverlapsBusy(
  startTime: string,
  durationMin: number,
  busy: { startTime: string; durationMin: number }[],
  gapMin = 15,
): boolean {
  const a0 = timeToMinsLocal(startTime)
  const a1 = a0 + durationMin
  return busy.some((b) => {
    const b0 = timeToMinsLocal(b.startTime)
    const b1 = b0 + (b.durationMin || 0)
    return a0 < b1 + gapMin && b0 < a1 + gapMin
  })
}

function BookingModal() {
  const { isOpen, closeBooking, payload } = useBookingModal()
  const { openGiftCertificate } = useGiftCertificateModal()
  const publicSettings = usePublicSettings()
  const contacts = usePublicContacts()
  const serverNow = useServerNow()
  const optionLists = usePublicOptionLists()
  const { designs: certDesignRows } = useCertificateDesigns(false)
  const draftRef = useRef(loadBookingDraft())
  const draft = draftRef.current
  const certDesignOptions = useMemo(() => allDesignOptions(certDesignRows), [certDesignRows])

  const [dateTimeOpen, setDateTimeOpen] = useState(false)
  const [birthdayPickerOpen, setBirthdayPickerOpen] = useState(false)
  const [birthdayPickerDate, setBirthdayPickerDate] = useState<Date>(() => moscowCalendarDate())
  const [wizardStep, setWizardStep] = useState<WizardStep>('form')
  const [otpDigits, setOtpDigits] = useState<string[]>(() => OTP_EMPTY())
  const [resendSec, setResendSec] = useState(60)
  const [otpResendUsed, setOtpResendUsed] = useState(false)
  const [holdExpiresAt, setHoldExpiresAt] = useState<string | null>(null)
  const [bookingId, setBookingId] = useState<string | null>(null)
  const [otpMsLeft, setOtpMsLeft] = useState(0)
  const [phone, setPhone] = useState(() => sanitizePhoneInput(draft?.phone ?? ''))
  const [email, setEmail] = useState(() => sanitizeEmailInput(draft?.email ?? ''))
  const [bookingError, setBookingError] = useState('')
  const [availTick, setAvailTick] = useState(0)
  const otpRefs = useRef<(HTMLInputElement | null)[]>([])

  type AircraftChoice = 'boeing-737' | 'mi-2' | 'combo'
  const [aircraft, setAircraft] = useState<AircraftChoice>(
    () => (draft?.aircraft as AircraftChoice) ?? 'boeing-737',
  )
  const gapMin = publicSettings?.bookingGapMin ?? 15
  const isCombo = aircraft === 'combo'
  const bookingSimChoices = useMemo(
    () =>
      simulatorChoicesFromList(optionLists?.simulator, [
        { value: 'boeing-737', label: 'Boeing 737NG' },
        { value: 'mi-2', label: 'Ми-2' },
      ]),
    [optionLists],
  )
  const comboLabel = useMemo(
    () =>
      labelForOption(optionLists?.cert_simulator, 'combo') ||
      labelForOption(optionLists?.simulator, 'combo') ||
      'Boeing + Ми-2',
    [optionLists],
  )
  const [durationMin, setDurationMin] = useState<FlightDurationMin>(
    () => draft?.durationMin ?? 30,
  )
  const [hasGiftCert, setHasGiftCert] = useState(false)
  const initialCertParts = parseCertificateParts(draft?.giftCertNumber ?? '', certDesignRows)
  const [certSeriesCode, setCertSeriesCode] = useState(initialCertParts.code)
  const [certDigits, setCertDigits] = useState(initialCertParts.digits)
  const giftCertNumber = buildCertificateNumber(certSeriesCode, certDigits)
  const [birthdayDiscount, setBirthdayDiscount] = useState(false)
  const [birthdayDate, setBirthdayDate] = useState(() => draft?.birthdayDate ?? '')
  const [happyHoursOnly, setHappyHoursOnly] = useState(false)
  const [selectedDate, setSelectedDate] = useState<Date | null>(() =>
    parseDraftDate(draft?.selectedDate),
  )
  const [selectedTime, setSelectedTime] = useState<BookingTimeSlot | null>(() => {
    const t = draft?.selectedTime
    return t && /^\d{1,2}:\d{2}$/.test(t) ? t : null
  })
  const [name, setName] = useState(() => sanitizePersonNameInput(draft?.name ?? ''))
  const [note, setNote] = useState(() => sanitizeNoteInput(draft?.note ?? ''))
  const [promoCodeHint, setPromoCodeHint] = useState('')
  const [payment, setPayment] = useState<'now' | 'visit'>(() => draft?.payment ?? 'visit')
  const [consent, setConsent] = useState(() => draft?.consent ?? false)
  const [submitted, setSubmitted] = useState(false)
  const [flightPrices, setFlightPrices] = useState<ApiPriceRow[]>([])
  const [promos, setPromos] = useState<ApiPromo[]>([])
  const [calendarMap, setCalendarMap] = useState<Record<string, CalendarStatus>>({})
  const [fullyClosedDates, setFullyClosedDates] = useState<Set<string>>(() => new Set())
  const [maintenanceList, setMaintenanceList] = useState<PublicMaintenance[]>([])
  const [bookingWindowMonths, setBookingWindowMonths] = useState(12)
  const [certValid, setCertValid] = useState<boolean | null>(null)
  const [certInfo, setCertInfo] = useState<CertValidity | null>(null)
  const [busySlots, setBusySlots] = useState<BusyInterval[]>([])
  const [busySlotsMi2, setBusySlotsMi2] = useState<BusyInterval[]>([])
  const [slotConflictHint, setSlotConflictHint] = useState('')

  const giftLocksSimAndDuration = hasGiftCert && certValid === true && Boolean(certInfo)
  const durationChoiceRows = useMemo(() => {
    if (isCombo) return [{ value: 60, label: '60 минут' }]
    const base = filterDurationChoicesForSimulator(
      durationChoicesFromList(optionLists?.duration),
      aircraft,
    )
    if (
      giftLocksSimAndDuration &&
      typeof certInfo?.durationMin === 'number' &&
      certInfo.durationMin > 0 &&
      !base.some((d) => d.value === certInfo.durationMin)
    ) {
      return [
        ...base,
        { value: certInfo.durationMin, label: `${certInfo.durationMin} минут` },
      ].sort((a, b) => a.value - b.value)
    }
    return base
  }, [optionLists, aircraft, isCombo, giftLocksSimAndDuration, certInfo?.durationMin])

  useEffect(() => {
    if (isCombo) return
    if (giftLocksSimAndDuration && typeof certInfo?.durationMin === 'number') {
      setDurationMin(certInfo.durationMin)
      return
    }
    setDurationMin((d) => clampDurationChoice(durationChoiceRows, d))
  }, [durationChoiceRows, isCombo, giftLocksSimAndDuration, certInfo?.durationMin])

  const clearSelectedDateTime = useCallback(() => {
    setSelectedDate(null)
    setSelectedTime(null)
    setSlotConflictHint('')
  }, [])

  const persistOtpPending = useCallback(
    (next: Partial<BookingOtpPending> & Pick<BookingOtpPending, 'bookingId' | 'holdExpiresAt'>) => {
      const row: BookingOtpPending = {
        bookingId: next.bookingId,
        holdExpiresAt: next.holdExpiresAt,
        email: next.email ?? email,
        otpResendUsed: next.otpResendUsed ?? otpResendUsed,
      }
      saveBookingOtpPending(row)
    },
    [email, otpResendUsed],
  )

  const clearOtpState = useCallback(() => {
    setWizardStep('form')
    setOtpDigits(OTP_EMPTY())
    setBookingId(null)
    setBookingError('')
    setResendSec(60)
    setOtpResendUsed(false)
    setHoldExpiresAt(null)
    setOtpMsLeft(0)
    clearBookingOtpPending()
  }, [])

  const startNewBookingFromOtp = useCallback(() => {
    clearOtpState()
    setSubmitted(false)
    setDateTimeOpen(false)
    setBirthdayPickerOpen(false)
  }, [clearOtpState])

  const resetDraftFields = useCallback(() => {
    setAircraft('boeing-737')
    setDurationMin(30)
    setHasGiftCert(false)
    setCertSeriesCode(certDesignOptions[0]?.code ?? 'S')
    setCertDigits('')
    setBirthdayDiscount(false)
    setBirthdayDate('')
    setHappyHoursOnly(false)
    setCertValid(null)
    setCertInfo(null)
    setSelectedDate(null)
    setSelectedTime(null)
    setName('')
    setPhone('')
    setEmail('')
    setNote('')
    setPayment('visit')
    setConsent(false)
    setSubmitted(false)
    setDateTimeOpen(false)
    setBirthdayPickerOpen(false)
    clearOtpState()
    clearBookingDraft()
  }, [certDesignOptions, clearOtpState])

  // При повторном открытии «Забронировать» — вернуть OTP / экран «видим запись»
  useEffect(() => {
    if (!isOpen) return
    const pending = loadBookingOtpPending()
    const step = otpStepFromPending(pending)
    if (!pending || !step) return
    setBookingId(pending.bookingId)
    setHoldExpiresAt(pending.holdExpiresAt)
    setOtpResendUsed(pending.otpResendUsed)
    if (pending.email) setEmail(pending.email)
    setOtpDigits(OTP_EMPTY())
    setBookingError('')
    setWizardStep(step)
    setDateTimeOpen(false)
    setBirthdayPickerOpen(false)
  }, [isOpen])

  const serverNowRef = useRef(serverNow)
  serverNowRef.current = serverNow
  /** Чтобы поздний ответ /public/promos не включал скидку после закрытия/повторного открытия. */
  const openSeqRef = useRef(0)

  useEffect(() => {
    if (!isOpen) {
      openSeqRef.current += 1
      setDateTimeOpen(false)
      setBirthdayPickerOpen(false)
      // Лояльности не тащим между открытиями — только явно из promo-контекста
      setHasGiftCert(false)
      setBirthdayDiscount(false)
      setHappyHoursOnly(false)
      setCertValid(null)
      setCertInfo(null)
      return
    }

    const seq = ++openSeqRef.current

    if (payload?.combo) {
      setAircraft('combo')
      setDurationMin(60)
    } else if (payload?.simulatorSlug != null || payload?.durationMin != null) {
      const { aircraft: ac, durationMin: d } = applyOpenPayload(
        payload,
        optionLists?.duration,
      )
      if (payload.simulatorSlug != null) setAircraft(ac)
      if (payload.durationMin != null) {
        setDurationMin(d)
      } else if (payload.simulatorSlug != null) {
        setDurationMin((prev) =>
          clampDurationForSimulator(ac, prev, optionLists?.duration),
        )
      }
    }

    // Сбрасываем переключатели, затем включаем только если открыли из промо-карточки
    setHasGiftCert(false)
    setBirthdayDiscount(false)
    setHappyHoursOnly(false)
    setPromoCodeHint('')
    setCertValid(null)
    setCertInfo(null)

    const wantedPromo = payload?.promo
    if (wantedPromo !== 'birthday' && wantedPromo !== 'happy-hours') return

    void apiFetch<ApiPromo[]>('/api/public/promos').then((rows) => {
      if (openSeqRef.current !== seq) return
      setPromos(rows)
      const now = serverNowRef.current
      if (wantedPromo === 'birthday') {
        const p = promoByType(rows, 'BIRTHDAY')
        if (isPromoUsableToday(p, now)) setBirthdayDiscount(true)
        return
      }
      const p = promoByType(rows, 'HAPPY_HOURS')
      if (!isPromoUsableToday(p, now)) return
      setHappyHoursOnly(true)
      setSelectedTime((t) => (t && isHappyHourTime(t) ? t : null))
      setSelectedDate((d) => (d && isWeekend(d) ? null : d))
    })
    // serverNow тикает каждую секунду — нельзя класть в deps (мерцание скидки).
  }, [isOpen, payload, optionLists?.duration])

  /** Занятость слотов на выбранную дату / тренажёр (+ Ми-2 для комбо) */
  useEffect(() => {
    if (!selectedDate) {
      setBusySlots([])
      setBusySlotsMi2([])
      return
    }
    const dateKey = format(selectedDate, 'yyyy-MM-dd')
    let cancelled = false
    const slug = isCombo ? 'boeing-737' : aircraft
    void apiFetch<{ busy: BusyInterval[] }>(
      `/api/public/availability?date=${encodeURIComponent(dateKey)}&simulatorSlug=${encodeURIComponent(slug)}`,
    )
      .then((r) => {
        if (!cancelled) setBusySlots(r.busy ?? [])
      })
      .catch(() => {
        if (!cancelled) setBusySlots([])
      })
    if (isCombo) {
      void apiFetch<{ busy: BusyInterval[] }>(
        `/api/public/availability?date=${encodeURIComponent(dateKey)}&simulatorSlug=mi-2`,
      )
        .then((r) => {
          if (!cancelled) setBusySlotsMi2(r.busy ?? [])
        })
        .catch(() => {
          if (!cancelled) setBusySlotsMi2([])
        })
    } else {
      setBusySlotsMi2([])
    }
    return () => {
      cancelled = true
    }
  }, [selectedDate, aircraft, durationMin, isCombo, availTick])

  useEffect(() => {
    saveBookingDraft({
      aircraft,
      durationMin,
      giftCertNumber,
      birthdayDate,
      selectedDate: selectedDate ? selectedDate.toISOString() : null,
      selectedTime,
      name,
      phone,
      email,
      note,
      payment,
      consent,
    })
  }, [
    aircraft,
    durationMin,
    giftCertNumber,
    birthdayDate,
    selectedDate,
    selectedTime,
    name,
    phone,
    email,
    note,
    payment,
    consent,
  ])

  const reloadBookingCalendar = useCallback(() => {
    void Promise.all([
      apiFetch<{
        days: { date: string; status: CalendarStatus; fullyClosed?: boolean }[]
        maintenance?: PublicMaintenance[]
        bookingWindowMonths?: number
      }>('/api/public/calendar'),
      apiFetch<ApiPriceRow[]>('/api/public/prices/flights'),
      apiFetch<{ bookingWindowMonths: number }>('/api/public/settings'),
      apiFetch<ApiPromo[]>('/api/public/promos'),
    ]).then(([cal, prices, settings, promoRows]) => {
      const map: Record<string, CalendarStatus> = {}
      const closed = new Set<string>()
      for (const d of cal.days) {
        map[d.date] = d.status
        if (d.fullyClosed || d.status === 'BLOCKED') closed.add(d.date)
      }
      setCalendarMap(map)
      setFullyClosedDates(closed)
      setMaintenanceList(cal.maintenance ?? [])
      setFlightPrices(prices)
      setPromos(promoRows)
      setBookingWindowMonths(cal.bookingWindowMonths ?? settings.bookingWindowMonths ?? 12)
    })
  }, [])

  useEffect(() => {
    if (!isOpen) return
    reloadBookingCalendar()
  }, [isOpen, reloadBookingCalendar])

  // Админ изменил календарь/ТО/цены — обновить открытую модалку (не только busy-слоты)
  useStoreSocket(() => {
    if (!isOpen) return
    setAvailTick((n) => n + 1)
    reloadBookingCalendar()
  })

  useEffect(() => {
    if (!hasGiftCert || !giftCertNumber.trim()) {
      setCertValid(null)
      setCertInfo(null)
      return
    }
    const timer = window.setTimeout(() => {
      void apiFetch<{
        valid: boolean
        simulatorSlug?: string
        durationMin?: number
        number?: string
        validFrom?: string
        validTo?: string
      }>(`/api/public/certificates/validate?number=${encodeURIComponent(giftCertNumber.trim())}`)
        .then((r) => {
          setCertValid(r.valid)
          if (r.valid && r.validFrom && r.validTo) {
            setCertInfo({
              validFrom: r.validFrom,
              validTo: r.validTo,
              simulatorSlug: r.simulatorSlug,
              durationMin: r.durationMin,
              number: r.number,
            })
            // Тренажёр и тариф с подарочного сертификата — фиксируем
            if (r.simulatorSlug === 'combo') {
              setAircraft('combo')
              setDurationMin(60)
            } else if (r.simulatorSlug === 'mi-2' || r.simulatorSlug === 'boeing-737') {
              setAircraft(r.simulatorSlug)
              if (typeof r.durationMin === 'number' && r.durationMin > 0) {
                setDurationMin(r.durationMin)
              }
            } else if (typeof r.durationMin === 'number' && r.durationMin > 0) {
              setDurationMin(r.durationMin)
            }
            setBirthdayDiscount(false)
            setHappyHoursOnly(false)
          } else {
            setCertInfo(null)
          }
        })
        .catch(() => {
          setCertValid(false)
          setCertInfo(null)
        })
    }, 350)
    return () => window.clearTimeout(timer)
  }, [hasGiftCert, giftCertNumber])

  const dateDisableOpts = useMemo(
    () => ({
      birthdayDiscount,
      birthdayDate,
      bookingWindowMonths,
      certificate: hasGiftCert && certValid && certInfo ? certInfo : null,
      requireValidCertificate: hasGiftCert && !(certValid === true && certInfo),
      timeSlots: isCombo
        ? buildComboCandidateStarts({ stepMin: Math.max(5, gapMin || 15), gapMin: gapMin || 15 })
        : buildPackedStartSlots({
            durationMin,
            gapMin,
            busy: [],
          }),
      happyHoursOnly,
      maintenance: maintenanceList,
      simulatorSlug: isCombo ? null : aircraft,
      comboMode: isCombo,
      durationMin: isCombo ? 30 : durationMin,
      fullyClosedDates,
      now: serverNow,
    }),
    [
      birthdayDiscount,
      birthdayDate,
      bookingWindowMonths,
      hasGiftCert,
      certValid,
      certInfo,
      happyHoursOnly,
      maintenanceList,
      aircraft,
      durationMin,
      isCombo,
      gapMin,
      fullyClosedDates,
      serverNow,
    ],
  )

  useEffect(() => {
    if (!selectedDate) return
    if (!isBookingDateDisabled(selectedDate, calendarMap, dateDisableOpts)) {
      return
    }
    // Дата только что закрыта (ТО / блокировка) — сбрасываем выбор, ищем ближайшую доступную
    setSelectedTime(null)
    const next = findFirstBookableDate(calendarMap, dateDisableOpts)
    setSelectedDate(next)
  }, [calendarMap, dateDisableOpts, selectedDate])

  const availableTimeSlots = useMemo(() => {
    const dur = isCombo ? 30 : durationMin
    if (isCombo) {
      // 2в1: ищем якорь, где свободна ЛЮБАЯ последовательность (Boeing→Ми-2 или Ми-2→Boeing)
      let slots = buildComboCandidateStarts({ stepMin: Math.max(5, gapMin || 15), gapMin: gapMin || 15 })
      if (happyHoursOnly) slots = slots.filter((t) => isHappyHourTime(t))
      if (!selectedDate) return slots
      const dateKey = format(selectedDate, 'yyyy-MM-dd')
      return slots.filter((t) => {
        if (isTimeSlotPast(selectedDate, t, serverNow)) return false
        return (
          resolveComboOrder({
            startTime: t,
            gapMin,
            busyBoeing: busySlots,
            busyMi2: busySlotsMi2,
            isMaintClosed: (slug, start) =>
              isSlotClosedByMaintenance(dateKey, start, 30, slug, maintenanceList),
          }) != null
        )
      })
    }
    let slots = buildPackedStartSlots({
      durationMin: dur,
      gapMin,
      busy: selectedDate ? busySlots : [],
    })
    if (happyHoursOnly) {
      slots = slots.filter((t) => isHappyHourTime(t))
    }
    if (selectedDate) {
      const dateKey = format(selectedDate, 'yyyy-MM-dd')
      slots = slots.filter((t) => {
        if (isTimeSlotPast(selectedDate, t, serverNow)) return false
        if (isSlotClosedByMaintenance(dateKey, t, dur, aircraft, maintenanceList)) {
          return false
        }
        if (slotOverlapsBusy(t, dur, busySlots, gapMin)) return false
        return true
      })
    }
    return slots
  }, [
    selectedDate,
    happyHoursOnly,
    durationMin,
    aircraft,
    maintenanceList,
    busySlots,
    busySlotsMi2,
    gapMin,
    isCombo,
    serverNow,
  ])

  useEffect(() => {
    if (selectedTime === null) return
    if (availableTimeSlots.length === 0) {
      setSelectedTime(null)
      setSlotConflictHint('На эту дату нет свободных слотов. Выберите другую дату или время.')
      return
    }
    if (!availableTimeSlots.includes(selectedTime)) {
      setSelectedTime(null)
      setSlotConflictHint(
        'Выбранное время занято или недоступно для этой длительности / тренажёра. Выберите другое время.',
      )
    } else {
      setSlotConflictHint('')
    }
  }, [availableTimeSlots, selectedTime])

  useEffect(() => {
    if (wizardStep !== 'otp') return
    const id = window.setInterval(() => {
      setResendSec((s) => (s <= 0 ? 0 : s - 1))
    }, 1000)
    return () => window.clearInterval(id)
  }, [wizardStep])

  useEffect(() => {
    if (wizardStep !== 'otp') return
    if (!otpDigits.every((d) => d.length === 1)) return
    if (!bookingId) return
    const code = otpDigits.join('')
    void apiFetch(`/api/public/bookings/${bookingId}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    })
      .then(() => {
        clearBookingOtpPending()
        setWizardStep('success')
      })
      .catch((err) => {
        const msg = err instanceof ApiError ? err.message : String(err ?? '')
        if (msg === 'CODE_EXPIRED' || /истёк|expired/i.test(msg)) {
          setWizardStep('otp-failed')
          return
        }
        setBookingError('Неверный код')
        setOtpDigits(OTP_EMPTY())
      })
  }, [otpDigits, wizardStep, bookingId])

  // Таймер 5 мин (идёт и при закрытом окне — ориентир holdExpiresAt)
  useEffect(() => {
    if ((wizardStep !== 'otp' && wizardStep !== 'otp-failed') || !holdExpiresAt) {
      setOtpMsLeft(0)
      return
    }
    const ends = new Date(holdExpiresAt).getTime()
    const tick = () => {
      const left = ends - Date.now()
      setOtpMsLeft(Math.max(0, left))
      if (left <= 0 && wizardStep === 'otp') setWizardStep('otp-failed')
    }
    tick()
    const id = window.setInterval(tick, 250)
    return () => window.clearInterval(id)
  }, [wizardStep, holdExpiresAt])

  useEffect(() => {
    if (wizardStep !== 'otp') return
    const id = window.requestAnimationFrame(() => otpRefs.current[0]?.focus())
    return () => window.cancelAnimationFrame(id)
  }, [wizardStep])

  const birthdayPromo = useMemo(() => promoByType(promos, 'BIRTHDAY'), [promos])
  const happyHoursPromo = useMemo(() => promoByType(promos, 'HAPPY_HOURS'), [promos])
  const birthdayPromoLive = isPromoUsableToday(birthdayPromo, serverNow)
  const happyHoursPromoLive = isPromoUsableToday(happyHoursPromo, serverNow)
  const bookingSimSlug = isCombo ? 'combo' : aircraft
  const birthdayAppliesToSim = promoAppliesToSimulator(birthdayPromo, bookingSimSlug)
  const happyAppliesToSim = promoAppliesToSimulator(happyHoursPromo, bookingSimSlug)

  useEffect(() => {
    // Пока акции не подгрузились — не гасим ручной переключатель (иначе мерцание).
    if (promos.length === 0) return
    if (birthdayDiscount && (!birthdayPromoLive || !birthdayAppliesToSim)) {
      setBirthdayDiscount(false)
    }
    if (happyHoursOnly && (!happyHoursPromoLive || !happyAppliesToSim)) {
      setHappyHoursOnly(false)
    }
  }, [
    promos.length,
    birthdayPromoLive,
    birthdayAppliesToSim,
    birthdayDiscount,
    happyHoursPromoLive,
    happyAppliesToSim,
    happyHoursOnly,
  ])

  /** Промокод в примечании → синяя плашка, если акция сейчас действует полностью. */
  const tryApplyHappyHoursFromNote = useCallback(
    (raw: string, opts?: { fromBlur?: boolean }) => {
      if (happyHoursOnly || hasGiftCert) {
        setNote(sanitizeNoteInput(raw))
        return
      }
      const { matched, rest } = extractHappyHoursPromoCode(raw)
      if (!matched) {
        setNote(sanitizeNoteInput(raw))
        if (promoCodeHint) setPromoCodeHint('')
        return
      }
      // Фраза ещё может дописываться (без blur) — ждём завершение ввода
      if (!opts?.fromBlur) {
        const trimmed = raw.trim()
        const aloneDone = /^[«"']?\s*сч[аa]стлив(?:ые|ый)?\s+час(?:ы|ов)?\s*[»"']?$/iu.test(
          trimmed,
        )
        const endedWithSep = /сч[аa]стлив(?:ые|ый)?\s+час(?:ы|ов)?\s*[»"']?\s*[,.;:!?]/iu.test(
          raw,
        )
        if (!aloneDone && !endedWithSep) {
          setNote(sanitizeNoteInput(raw))
          return
        }
      }

      if (!happyHoursPromoLive) {
        setNote(sanitizeNoteInput(raw))
        setPromoCodeHint(
          'Промокод распознан, но акция «Счастливые часы» сейчас недоступна (срок или отключена).',
        )
        return
      }
      if (!happyAppliesToSim) {
        setNote(sanitizeNoteInput(raw))
        setPromoCodeHint(
          'Промокод распознан, но акция не действует для выбранного тренажёра.',
        )
        return
      }

      setPromoCodeHint('')
      setNote(sanitizeNoteInput(rest))
      setBirthdayDiscount(false)
      setBirthdayPickerOpen(false)
      setHasGiftCert(false)
      setCertValid(null)
      setCertInfo(null)
      setHappyHoursOnly(true)
      setSelectedTime((t) => (t && isHappyHourTime(t) ? t : null))
      setSelectedDate((d) => (d && isWeekend(d) ? null : d))
      setDateTimeOpen(false)
    },
    [
      happyHoursOnly,
      hasGiftCert,
      promoCodeHint,
      happyHoursPromoLive,
      happyAppliesToSim,
    ],
  )

  const priceByn = useMemo(() => {
    const plane30 = getBaseFlightPrice(flightPrices, 'boeing-737', 30)
    const heli30 = getBaseFlightPrice(flightPrices, 'mi-2', 30)
    const singleBase = getBaseFlightPrice(
      flightPrices,
      aircraft as 'boeing-737' | 'mi-2',
      durationMin,
    )
    const birthdayOk =
      birthdayDiscount &&
      birthdayPromoLive &&
      birthdayAppliesToSim
    const happyOk = happyHoursOnly && happyHoursPromoLive && happyAppliesToSim
    if (!selectedDate || !selectedTime) {
      return isCombo ? plane30 + heli30 : singleBase
    }
    const dateKey = format(selectedDate, 'yyyy-MM-dd')
    const dayStatus = calendarMap[dateKey]
    const discountOpts = {
      birthdayDiscount: birthdayOk,
      birthdayDate,
      selectedDate,
      selectedTime,
      dayStatus,
      birthdayDiscountPercent: birthdayPromo?.discountPercent,
      happyHoursSelected: happyOk,
      happyHoursDiscountPercent: happyHoursPromo?.discountPercent,
    }
    if (isCombo) {
      return computeBookingPriceByn({
        legs: [plane30, heli30],
        ...discountOpts,
      })
    }
    return computeBookingPriceByn({
      base: singleBase,
      ...discountOpts,
    })
  }, [
    aircraft,
    durationMin,
    flightPrices,
    birthdayDiscount,
    birthdayDate,
    selectedDate,
    selectedTime,
    calendarMap,
    isCombo,
    birthdayPromoLive,
    birthdayAppliesToSim,
    happyHoursOnly,
    happyHoursPromoLive,
    happyAppliesToSim,
    birthdayPromo?.discountPercent,
    happyHoursPromo?.discountPercent,
  ])

  const priceBaseByn = useMemo(() => {
    if (isCombo) {
      return (
        getBaseFlightPrice(flightPrices, 'boeing-737', 30) +
        getBaseFlightPrice(flightPrices, 'mi-2', 30)
      )
    }
    return getBaseFlightPrice(flightPrices, aircraft as 'boeing-737' | 'mi-2', durationMin)
  }, [aircraft, durationMin, flightPrices, isCombo])

  const appliedDiscountPercent = useMemo(() => {
    if (!selectedDate || !selectedTime) return 0
    if (priceBaseByn <= 0 || priceByn >= priceBaseByn) return 0
    if (birthdayDiscount && birthdayPromoLive && birthdayAppliesToSim) {
      return birthdayPromo?.discountPercent ?? 15
    }
    if (happyHoursOnly && happyHoursPromoLive && happyAppliesToSim) {
      return happyHoursPromo?.discountPercent ?? 10
    }
    return 0
  }, [
    selectedDate,
    selectedTime,
    priceBaseByn,
    priceByn,
    birthdayDiscount,
    birthdayPromoLive,
    birthdayAppliesToSim,
    birthdayPromo?.discountPercent,
    happyHoursOnly,
    happyHoursPromoLive,
    happyAppliesToSim,
    happyHoursPromo?.discountPercent,
  ])

  const dateTimeLabel = useMemo(() => {
    if (!selectedDate || !selectedTime) return ''
    return formatSlotDisplay(selectedDate, selectedTime)
  }, [selectedDate, selectedTime])

  const fieldErrors = useMemo(() => {
    const dateTimeInvalid =
      !selectedDate ||
      !selectedTime ||
      isBookingDateDisabled(selectedDate, calendarMap, dateDisableOpts) ||
      isTimeSlotPast(selectedDate, selectedTime, serverNow) ||
      (happyHoursOnly && !isHappyHourTime(selectedTime))
    return {
      name: !isPersonNameValid(name),
      phone: !isPhoneValid(phone),
      email: !isEmailValid(email),
      giftCert:
        hasGiftCert &&
        (!giftCertNumber.trim() ||
          !isCertificateNumberInputValid(giftCertNumber) ||
          certValid !== true),
      birthday: birthdayDiscount && !isBirthdayInputValid(birthdayDate),
      consent: !consent,
      dateTime: dateTimeInvalid,
    }
  }, [
    name,
    phone,
    email,
    hasGiftCert,
    giftCertNumber,
    certValid,
    birthdayDiscount,
    birthdayDate,
    consent,
    selectedDate,
    selectedTime,
    calendarMap,
    dateDisableOpts,
    happyHoursOnly,
  ])

  const dismissBookingModal = useCallback(() => {
    setDateTimeOpen(false)
    setBirthdayPickerOpen(false)
    // Черновик имени/телефона/даты и т.д. не сбрасываем при закрытии —
    // клиент может выбрать другой тариф и продолжить без повторного ввода.
    // Полный сброс только после успешной брони.
    if (wizardStep === 'success') {
      resetDraftFields()
    } else if (wizardStep === 'otp' || wizardStep === 'otp-failed') {
      if (bookingId && holdExpiresAt) {
        persistOtpPending({
          bookingId,
          holdExpiresAt,
          email,
          otpResendUsed,
        })
      }
      // Состояние OTP оставляем в sessionStorage — при следующем «Забронировать» вернёмся сюда
      setOtpDigits(OTP_EMPTY())
      setBookingError('')
    }
    closeBooking()
  }, [
    bookingId,
    closeBooking,
    email,
    holdExpiresAt,
    otpResendUsed,
    persistOtpPending,
    resetDraftFields,
    wizardStep,
  ])

  const onDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open) dismissBookingModal()
    },
    [dismissBookingModal],
  )

  const confirmDateTime = useCallback(() => {
    setDateTimeOpen(false)
  }, [])

  const openBirthdayPicker = useCallback(() => {
    const parsed = parseBirthdayDdMm(birthdayDate, new Date().getFullYear())
    setBirthdayPickerDate(parsed ?? moscowCalendarDate())
    setDateTimeOpen(false)
    setBirthdayPickerOpen(true)
  }, [birthdayDate])

  const confirmBirthdayDate = useCallback(() => {
    setBirthdayDate(format(birthdayPickerDate, 'dd.MM'))
    setBirthdayPickerOpen(false)
  }, [birthdayPickerDate])

  const dayPickerClassNames = {
    [UI.Root]: 'w-full',
    [UI.Months]: 'flex w-full flex-col gap-2',
    [UI.Month]: 'w-full',
    [UI.MonthGrid]: 'w-full table-fixed border-separate border-spacing-1',
    [UI.MonthCaption]: 'flex items-center justify-between px-1 py-2',
    [UI.CaptionLabel]: 'text-[15px] font-bold capitalize text-[#002D62] min-[990px]:text-[16px]',
    [UI.Nav]: 'flex items-center gap-1',
    [UI.PreviousMonthButton]:
      'inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#d1d5db] text-[#002D62] hover:bg-[#f0f1f3]',
    [UI.NextMonthButton]:
      'inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#d1d5db] text-[#002D62] hover:bg-[#f0f1f3]',
    [UI.Weekdays]: 'w-full',
    [UI.Weekday]:
      'px-0 py-1.5 text-center text-[10px] font-semibold uppercase leading-tight text-[#002D62] min-[400px]:py-2 min-[400px]:text-[11px]',
    [UI.Week]: '',
    [UI.Day]: 'group p-0.5 text-center align-middle',
    [UI.DayButton]:
      [
        'mx-auto flex h-10 w-10 items-center justify-center rounded-lg border border-transparent text-[13px] font-medium text-[#002D62] transition-colors',
        'hover:bg-[#e8f2ff] min-[400px]:h-11 min-[400px]:w-11 min-[400px]:text-[14px]',
        'group-data-[selected=true]:border-[#0075FF] group-data-[selected=true]:bg-[#e8f2ff] group-data-[selected=true]:font-semibold group-data-[selected=true]:text-[#0075FF] group-data-[selected=true]:hover:bg-[#dbeafe]',
        'group-data-[today=true]:ring-1 group-data-[today=true]:ring-[#0075FF]/45',
        'group-data-[selected=true]:ring-0',
        'group-data-[outside=true]:text-[#c5cad1] group-data-[outside=true]:opacity-70',
        'group-data-[disabled=true]:text-[#9ca3af] group-data-[disabled=true]:opacity-60 group-data-[disabled=true]:ring-0',
        'disabled:border-transparent disabled:text-[#9ca3af] disabled:opacity-60',
      ].join(' '),
    [SelectionState.selected]:
      '[&>button]:border-[#0075FF] [&>button]:bg-[#e8f2ff] [&>button]:font-semibold [&>button]:text-[#0075FF] [&>button]:hover:bg-[#dbeafe] [&>button]:ring-0',
    [DayFlag.today]: '',
    [DayFlag.outside]: '',
    [DayFlag.disabled]: '',
  } as const

  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isOpen) return
    scrollRef.current?.scrollTo({ top: 0 })
  }, [isOpen, dateTimeOpen, birthdayPickerOpen, wizardStep])

  return (
    <Dialog.Root open={isOpen} onOpenChange={onDialogOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/45" />
        {/*
          Скролл именно на Dialog.Content: иначе react-remove-scroll (Radix)
          блокирует wheel/touch на внешнем wrapper — скролл «то работает, то нет».
          my-auto центрирует короткую карточку и не обрезает верх у высокой.
        */}
        <Dialog.Content
          ref={scrollRef}
          className="fixed inset-0 z-[101] overflow-y-auto overscroll-contain bg-transparent p-0 shadow-none outline-none focus:outline-none"
          onOpenAutoFocus={(e) => {
            if (wizardStep === 'form' && (dateTimeOpen || birthdayPickerOpen)) e.preventDefault()
          }}
          onPointerDownOutside={(e) => {
            // Content на весь экран — «снаружи» почти нет; закрытие через backdrop ниже
            e.preventDefault()
          }}
          onInteractOutside={(e) => {
            e.preventDefault()
          }}
          onEscapeKeyDown={() => {
            dismissBookingModal()
          }}
        >
          <div
            className="flex min-h-full justify-center px-[10px] py-6 min-[480px]:py-8 min-[990px]:py-10"
            onPointerDown={(e) => {
              if (e.target === e.currentTarget) dismissBookingModal()
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) dismissBookingModal()
            }}
          >
            <div
              className="relative my-auto w-[min(calc(100vw-20px),960px)] max-w-[960px] rounded-2xl bg-white p-4 shadow-[0_24px_80px_rgba(0,45,98,0.22)] min-[480px]:p-5 min-[990px]:rounded-[24px] min-[990px]:p-8"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
          <div className="relative">
            <div className="mb-4 flex min-h-9 items-start justify-between gap-3">
              {wizardStep === 'form' ? (
                <div className="flex flex-1 flex-col items-center gap-1 pr-10">
                  <Dialog.Title className="text-center text-[20px] font-bold leading-tight text-[#002D62] min-[990px]:text-[22px]">
                    Бронирование полета
                  </Dialog.Title>
                  <button
                    type="button"
                    className="text-[13px] font-semibold text-[#0075FF] underline-offset-2 hover:underline"
                    onClick={() => {
                      closeBooking()
                      openGiftCertificate({
                        product:
                          aircraft === 'mi-2'
                            ? 'mi-2'
                            : aircraft === 'combo'
                              ? 'both'
                              : 'boeing-737',
                      })
                    }}
                  >
                    Хочу подарочный сертификат →
                  </button>
                </div>
              ) : wizardStep === 'otp' || wizardStep === 'otp-failed' ? (
                <Dialog.Title className="sr-only">Подтверждение email</Dialog.Title>
              ) : (
                <Dialog.Title className="sr-only">Бронирование оформлено</Dialog.Title>
              )}
              <button
                type="button"
                className="absolute right-0 top-0 z-10 inline-flex h-9 w-9 items-center justify-center rounded-full text-[#002D62] hover:bg-[#f0f1f3]"
                aria-label="Закрыть"
                onClick={() => dismissBookingModal()}
              >
                <span className="text-2xl leading-none" aria-hidden>
                  ×
                </span>
              </button>
            </div>

            {wizardStep === 'success' ? (
              <div className="flex flex-col items-center justify-center px-2 py-10 text-center min-[990px]:py-14">
                <p className="text-[22px] font-bold leading-tight text-[#002D62] min-[990px]:text-[26px]">
                  Спасибо за бронирование!
                </p>
                <p className="mt-3 max-w-[340px] text-[15px] font-medium leading-relaxed text-[#5a6578] min-[990px]:mt-4 min-[990px]:text-[16px]">
                  Мы будем рады видеть вас!
                </p>
                <button
                  type="button"
                  className="mt-8 w-full max-w-[280px] rounded-xl bg-[linear-gradient(180deg,#4da3ff_0%,#0075ff_48%,#0050b3_100%)] py-3.5 text-[16px] font-semibold text-white shadow-[0_8px_24px_rgba(0,117,255,0.35)] transition-opacity hover:opacity-95"
                  onClick={() => dismissBookingModal()}
                >
                  Готово
                </button>
              </div>
            ) : wizardStep === 'otp-failed' ? (
              <div className="flex flex-col items-center px-2 py-8 text-center min-[990px]:py-12">
                <h2 className="text-[20px] font-bold leading-snug text-[#002D62] min-[990px]:text-[22px]">
                  Мы видим вашу запись
                </h2>
                <p className="mt-4 max-w-[420px] text-[14px] font-medium leading-relaxed text-[#5a6578] min-[990px]:text-[15px]">
                  Менеджер свяжется с вами для подтверждения. Или перезвоните нам по телефону{' '}
                  <a
                    href={phoneToTelHref(contacts.phone)}
                    className="font-semibold text-[#0075FF] underline-offset-2 hover:underline"
                  >
                    {contacts.phone}
                  </a>
                  .
                </p>
                <div className="mt-8 flex w-full max-w-[320px] flex-col gap-3">
                  <button
                    type="button"
                    className="w-full rounded-xl bg-[linear-gradient(180deg,#4da3ff_0%,#0075ff_48%,#0050b3_100%)] py-3.5 text-[16px] font-semibold text-white shadow-[0_8px_24px_rgba(0,117,255,0.35)]"
                    onClick={() => startNewBookingFromOtp()}
                  >
                    Оставить новую бронь
                  </button>
                  <button
                    type="button"
                    className="w-full rounded-xl border border-[#d1d5db] bg-white py-3.5 text-[15px] font-semibold text-[#002D62] transition-colors hover:border-[#0075FF]/50"
                    onClick={() => {
                      clearOtpState()
                      setDateTimeOpen(false)
                      setBirthdayPickerOpen(false)
                      closeBooking()
                      openGiftCertificate()
                    }}
                  >
                    Подарить новый полёт
                  </button>
                  <button
                    type="button"
                    className="text-[14px] font-medium text-[#5a6578] underline-offset-2 hover:underline"
                    onClick={() => dismissBookingModal()}
                  >
                    Закрыть
                  </button>
                </div>
              </div>
            ) : wizardStep === 'otp' ? (
              <div className="flex flex-col px-1 pt-1 min-[990px]:px-2">
                <h2 className="text-center text-[18px] font-bold leading-snug text-[#1a1f2e] min-[990px]:text-[20px]">
                  Подтвердите бронирование
                </h2>
                <p className="mt-4 text-center text-[13px] font-medium leading-relaxed text-[#6b7289] min-[990px]:mt-5 min-[990px]:text-[14px]">
                  Введите код из письма, отправленного на {email || 'указанный email'}.
                </p>
                <p className="mt-3 text-center text-[15px] font-semibold text-[#002D62] min-[990px]:text-[16px]">
                  Осталось{' '}
                  <span className="tabular-nums text-[#0075FF]">{formatOtpCountdown(otpMsLeft)}</span>
                </p>
                {bookingError ? (
                  <p className="mt-3 text-center text-[13px] font-medium text-red-600">{bookingError}</p>
                ) : null}
                <div className="mt-8 flex justify-center gap-2 min-[990px]:mt-10 min-[990px]:gap-2.5">
                  {otpDigits.map((digit, i) => (
                    <input
                      key={i}
                      ref={(el) => {
                        otpRefs.current[i] = el
                      }}
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={1}
                      value={digit}
                      onChange={(e) => {
                        setBookingError('')
                        const v = sanitizeOtpDigitInput(e.target.value)
                        setOtpDigits((prev) => {
                          const next = [...prev]
                          next[i] = v
                          return next
                        })
                        if (v) otpRefs.current[i + 1]?.focus()
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Backspace' && i > 0 && e.currentTarget.value === '') {
                          otpRefs.current[i - 1]?.focus()
                        }
                      }}
                      onPaste={(e) => {
                        if (i !== 0) return
                        e.preventDefault()
                        const raw = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6)
                        const chars = raw.split('')
                        setOtpDigits(() => {
                          const next = ['', '', '', '', '', '']
                          for (let j = 0; j < chars.length; j++) next[j] = chars[j] ?? ''
                          return next
                        })
                        window.requestAnimationFrame(() => {
                          otpRefs.current[Math.min(chars.length, 5)]?.focus()
                        })
                      }}
                      className="h-12 w-10 rounded-lg border-2 border-[#d1d5db] bg-white text-center text-[18px] font-semibold text-[#002D62] outline-none transition-colors focus:border-[#002D62] min-[990px]:h-14 min-[990px]:w-11 min-[990px]:text-[20px]"
                    />
                  ))}
                </div>
                <p className="mt-8 text-center text-[13px] font-medium text-[#5a6578] min-[990px]:mt-10 min-[990px]:text-[14px]">
                  {otpResendUsed ? (
                    <span>Повторная отправка кода уже использована.</span>
                  ) : resendSec > 0 ? (
                    <>
                      Запросить новый код можно через{' '}
                      <span className="font-semibold text-[#0075FF]">{resendSec} сек</span>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="font-semibold text-[#0075FF] underline-offset-2 hover:underline"
                      onClick={() => {
                        if (!bookingId) return
                        void apiFetch<{
                          ok: boolean
                          resendLeft?: number
                          holdExpiresAt?: string
                        }>(`/api/public/bookings/${bookingId}/resend-code`, { method: 'POST' })
                          .then(() => {
                            setOtpResendUsed(true)
                            setResendSec(60)
                            setBookingError('')
                            // Таймер 5 мин от заявки не сбрасываем
                            if (bookingId && holdExpiresAt) {
                              persistOtpPending({
                                bookingId,
                                holdExpiresAt,
                                email,
                                otpResendUsed: true,
                              })
                            }
                          })
                          .catch((err) => {
                            const msg = err instanceof ApiError ? err.message : ''
                            if (msg === 'CODE_EXPIRED' || /истёк|expired/i.test(msg)) {
                              setWizardStep('otp-failed')
                              return
                            }
                            if (msg === 'RESEND_LIMIT') {
                              setOtpResendUsed(true)
                              setBookingError('Повторная отправка доступна только один раз')
                            } else {
                              setBookingError('Повторная отправка пока недоступна')
                            }
                          })
                      }}
                    >
                      отправить снова (один раз)
                    </button>
                  )}
                </p>
              </div>
            ) : birthdayPickerOpen ? (
              <div className="flex flex-col">
                <button
                  type="button"
                  onClick={() => setBirthdayPickerOpen(false)}
                  className="mb-3 self-start text-[14px] font-semibold text-[#0075FF] underline-offset-2 hover:underline min-[990px]:text-[15px]"
                >
                  ← Назад к форме
                </button>
                <div className="min-w-0">
                  <p className="mb-2 text-[14px] font-semibold text-[#002D62] min-[990px]:text-[15px]">
                    Число и месяц рождения (год не нужен)
                  </p>
                  <DayPicker
                    mode="single"
                    required
                    selected={birthdayPickerDate}
                    onSelect={(d) => {
                      if (d) setBirthdayPickerDate(d)
                    }}
                    locale={ruRdp}
                    fixedWeeks
                    showOutsideDays
                    className="booking-rdp w-full max-w-none [--rdp-accent-color:#0075FF] [--rdp-background-color:#fff]"
                    classNames={dayPickerClassNames}
                  />
                </div>

                <div className="mt-4 border-t border-dotted border-[#0075FF] pt-4 min-[990px]:mt-5 min-[990px]:pt-5">
                  <div className="flex flex-col gap-3 min-[990px]:flex-row min-[990px]:items-center min-[990px]:justify-between">
                    <p className="text-[14px] font-semibold text-[#002D62] min-[990px]:text-[15px]">
                      {format(birthdayPickerDate, 'dd.MM')}
                    </p>
                    <button
                      type="button"
                      onClick={confirmBirthdayDate}
                      className="w-full rounded-xl bg-[linear-gradient(180deg,#4da3ff_0%,#0075ff_48%,#0050b3_100%)] px-8 py-2.5 text-[15px] font-semibold text-white shadow-[0_6px_20px_rgba(0,117,255,0.35)] min-[990px]:w-auto min-[990px]:py-3"
                    >
                      Продолжить
                    </button>
                  </div>
                </div>
              </div>
            ) : !dateTimeOpen ? (
              <div>
                <div className="flex flex-col gap-5 min-[990px]:gap-6">
                  <div
                    className={[
                      'grid gap-2 min-[520px]:gap-3',
                      bookingSimChoices.length + 1 <= 2
                        ? 'grid-cols-1 min-[520px]:grid-cols-2'
                        : 'grid-cols-1 min-[520px]:grid-cols-3',
                    ].join(' ')}
                  >
                    {bookingSimChoices
                      .filter((s) => s.value !== 'combo')
                      .map((s) => (
                        <Pill
                          key={s.value}
                          selected={aircraft === s.value}
                          disabled={giftLocksSimAndDuration}
                          className="w-full py-3"
                          onClick={() => {
                            const next = s.value as 'boeing-737' | 'mi-2'
                            if (aircraft !== next) clearSelectedDateTime()
                            setAircraft(next)
                            setDurationMin((d) =>
                              clampDurationChoice(
                                filterDurationChoicesForSimulator(
                                  durationChoicesFromList(optionLists?.duration),
                                  next,
                                ),
                                d,
                              ),
                            )
                          }}
                        >
                          {s.label}
                        </Pill>
                      ))}
                    <Pill
                      selected={aircraft === 'combo'}
                      disabled={giftLocksSimAndDuration}
                      className="w-full py-3"
                      onClick={() => {
                        if (aircraft !== 'combo') clearSelectedDateTime()
                        setAircraft('combo')
                        setDurationMin(60)
                      }}
                    >
                      {comboLabel}
                    </Pill>
                  </div>

                  <div>
                    <p className="mb-2 text-center text-[14px] font-semibold text-[#002D62] min-[990px]:text-[15px]">
                      {giftLocksSimAndDuration
                        ? 'Тариф по подарочному сертификату'
                        : isCombo
                          ? `${comboLabel}: 30 мин + 30 мин (пауза между ними)`
                          : 'Выберите продолжительность полета'}
                    </p>
                    <div
                      className={[
                        'grid gap-2 min-[640px]:gap-3',
                        durationChoiceRows.length <= 2
                          ? 'grid-cols-2'
                          : 'grid-cols-2 min-[640px]:grid-cols-4',
                      ].join(' ')}
                    >
                      {durationChoiceRows.map((d) => (
                        <Pill
                          key={d.value}
                          selected={durationMin === d.value}
                          disabled={giftLocksSimAndDuration}
                          onClick={() => {
                            if (durationMin !== d.value) {
                              setSelectedTime(null)
                              setSlotConflictHint('')
                            }
                            setDurationMin(d.value)
                          }}
                          className="!normal-case !tracking-normal"
                        >
                          {d.label}
                        </Pill>
                      ))}
                    </div>
                    {giftLocksSimAndDuration ? (
                      <p className="mt-2 text-center text-[12px] text-[#5a6578]">
                        Тренажёр и длительность заданы сертификатом и недоступны для изменения.
                      </p>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 gap-4 min-[700px]:grid-cols-2 min-[700px]:items-start min-[700px]:gap-6">
                    <div className="flex min-w-0 flex-col gap-3">
                      <SwitchRow
                        label="Есть подарочный сертификат"
                        checked={hasGiftCert}
                        onChange={(v) => {
                          setHasGiftCert(v)
                          if (v) {
                            setBirthdayDiscount(false)
                            setHappyHoursOnly(false)
                            setDateTimeOpen(false)
                            setBirthdayPickerOpen(false)
                          } else {
                            setCertValid(null)
                            setCertInfo(null)
                          }
                        }}
                      />
                      <SwitchRow
                        label={
                          birthdayPromoLive
                            ? `Хочу скидку в день рождения${
                                birthdayPromo?.discountPercent
                                  ? ` (−${birthdayPromo.discountPercent}%)`
                                  : ''
                              }`
                            : 'Скидка в день рождения недоступна'
                        }
                        checked={birthdayDiscount}
                        disabled={!birthdayPromoLive || !birthdayAppliesToSim}
                        title={
                          !birthdayPromoLive
                            ? 'Акция не действует сегодня (срок или отключена в админке)'
                            : !birthdayAppliesToSim
                              ? 'Акция не распространяется на выбранный тренажёр'
                              : undefined
                        }
                        onChange={(v) => {
                          setBirthdayDiscount(v)
                          if (v) {
                            setHasGiftCert(false)
                            setCertValid(null)
                            setCertInfo(null)
                            setHappyHoursOnly(false)
                            setDateTimeOpen(false)
                          } else {
                            setBirthdayPickerOpen(false)
                          }
                        }}
                      />
                    </div>

                    <div className="flex min-w-0 flex-col">
                      <SwitchReveal open={!hasGiftCert && !birthdayDiscount}>
                        <span className={labelClass()}>Дата и время бронирования</span>
                        <button
                          type="button"
                          onClick={() => {
                            setBirthdayPickerOpen(false)
                            setDateTimeOpen(true)
                          }}
                          className={calendarFieldShellClass(submitted && fieldErrors.dateTime)}
                          tabIndex={!hasGiftCert && !birthdayDiscount ? undefined : -1}
                        >
                          <span
                            className={[
                              'text-[14px] font-medium min-[990px]:text-[15px]',
                              dateTimeLabel ? 'text-[#002D62]' : 'text-[#8b95a8]',
                            ].join(' ')}
                          >
                            {dateTimeLabel || 'Выберите дату и время'}
                          </span>
                          <CalendarFieldIcon />
                        </button>
                        <SwitchReveal open={happyHoursOnly}>
                          <PromoTip>
                            <p className="mb-0">
                              Счастливые часы: доступны только будни и слоты с 12:00 до 15:00 — другие
                              даты и время выбрать нельзя.
                            </p>
                          </PromoTip>
                        </SwitchReveal>
                      </SwitchReveal>

                      <SwitchReveal open={hasGiftCert}>
                        <span className={labelClass()}>Номер подарочного сертификата</span>
                        <div
                          className={[
                            'flex overflow-hidden rounded-lg border bg-[#f0f1f3]',
                            submitted && fieldErrors.giftCert
                              ? 'border-red-500'
                              : 'border-[#d1d5db] focus-within:border-[#0075FF] focus-within:ring-1 focus-within:ring-[#0075FF]/30',
                          ].join(' ')}
                        >
                          <label className="relative flex shrink-0 items-stretch border-r border-[#d1d5db] bg-white">
                            <select
                              value={certSeriesCode}
                              onChange={(e) => {
                                const code = e.target.value
                                setCertSeriesCode(code)
                                setCertDigits((d) =>
                                  sanitizeCertificateDigitsInput(d, maxDigitsForCode(code)),
                                )
                              }}
                              className="h-full max-w-[11rem] cursor-pointer appearance-none bg-transparent py-2.5 pl-3 pr-7 text-[13px] font-semibold text-[#002D62] outline-none min-[990px]:text-[14px]"
                              aria-label="Серия сертификата"
                              tabIndex={hasGiftCert ? undefined : -1}
                            >
                              {certDesignOptions.map((o) => (
                                <option key={o.value} value={o.code}>
                                  {o.code}
                                </option>
                              ))}
                            </select>
                          </label>
                          <input
                            className="min-w-0 flex-1 border-0 bg-transparent px-3 py-2.5 text-[14px] font-medium text-[#002D62] outline-none placeholder:text-[#8b95a8] min-[990px]:text-[15px]"
                            placeholder="Цифры"
                            value={certDigits}
                            onChange={(e) =>
                              setCertDigits(
                                sanitizeCertificateDigitsInput(
                                  e.target.value,
                                  maxDigitsForCode(certSeriesCode),
                                ),
                              )
                            }
                            inputMode="numeric"
                            autoComplete="off"
                            spellCheck={false}
                            tabIndex={hasGiftCert ? undefined : -1}
                          />
                        </div>
                        <p className="mt-1.5 text-[12px] text-[#5a6578]">
                          Полный номер:{' '}
                          <span className="font-semibold text-[#002D62]">{giftCertNumber}</span>
                        </p>
                        <PromoTip>
                          <p className="mb-0">
                            Дата полёта выбирается только после проверки сертификата и только в
                            пределах срока его действия — свободный выбор даты недоступен.
                          </p>
                          {certDigits.trim() ? (
                            <p
                              className={`mb-0 mt-2 text-sm font-medium ${
                                certValid
                                  ? 'text-green-700'
                                  : certValid === false
                                    ? 'text-red-600'
                                    : 'text-[#5a6578]'
                              }`}
                            >
                              {certValid === null
                                ? 'Проверяем сертификат…'
                                : certValid && certInfo
                                  ? `Сертификат найден · ${formatAdminDate(certInfo.validFrom)} — ${formatAdminDate(certInfo.validTo)}`
                                  : 'Сертификат не найден или недействителен'}
                            </p>
                          ) : null}
                        </PromoTip>
                        <SwitchReveal open={Boolean(certValid && certInfo)}>
                          <span className={labelClass()}>Дата и время бронирования</span>
                          <button
                            type="button"
                            onClick={() => {
                              setBirthdayPickerOpen(false)
                              setDateTimeOpen(true)
                            }}
                            className={calendarFieldShellClass(submitted && fieldErrors.dateTime)}
                            tabIndex={certValid && certInfo ? undefined : -1}
                          >
                            <span
                              className={[
                                'text-[14px] font-medium min-[990px]:text-[15px]',
                                dateTimeLabel ? 'text-[#002D62]' : 'text-[#8b95a8]',
                              ].join(' ')}
                            >
                              {dateTimeLabel || 'Выберите дату и время'}
                            </span>
                            <CalendarFieldIcon />
                          </button>
                        </SwitchReveal>
                      </SwitchReveal>

                      <SwitchReveal open={birthdayDiscount}>
                        <span className={labelClass()}>Число и месяц рождения</span>
                        <button
                          type="button"
                          onClick={openBirthdayPicker}
                          className={calendarFieldShellClass(submitted && fieldErrors.birthday)}
                          tabIndex={birthdayDiscount ? undefined : -1}
                        >
                          <span
                            className={[
                              'text-[14px] font-medium min-[990px]:text-[15px]',
                              birthdayDate ? 'text-[#002D62]' : 'text-[#8b95a8]',
                            ].join(' ')}
                          >
                            {birthdayDate || 'Введите число и месяц рождения'}
                          </span>
                          <CalendarFieldIcon />
                        </button>
                        <PromoTip>
                          <p className="mb-0">
                            Сначала укажите день рождения. Дату полёта можно выбрать только в окне
                            ±3 дня от этой даты — поэтому обычный выбор даты скрыт. Нужен документ.
                          </p>
                        </PromoTip>
                        <SwitchReveal open={isBirthdayInputValid(birthdayDate)}>
                          <span className={labelClass()}>Дата и время бронирования</span>
                          <button
                            type="button"
                            onClick={() => {
                              setBirthdayPickerOpen(false)
                              setDateTimeOpen(true)
                            }}
                            className={calendarFieldShellClass(submitted && fieldErrors.dateTime)}
                            tabIndex={isBirthdayInputValid(birthdayDate) ? undefined : -1}
                          >
                            <span
                              className={[
                                'text-[14px] font-medium min-[990px]:text-[15px]',
                                dateTimeLabel ? 'text-[#002D62]' : 'text-[#8b95a8]',
                              ].join(' ')}
                            >
                              {dateTimeLabel || 'Выберите дату и время'}
                            </span>
                            <CalendarFieldIcon />
                          </button>
                        </SwitchReveal>
                      </SwitchReveal>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 min-[700px]:grid-cols-2 min-[700px]:gap-6">
                    <div className="min-w-0">
                      <label className={labelClass()} htmlFor="booking-name">
                        Имя
                      </label>
                      <input
                        id="booking-name"
                        className={inputClass(submitted && fieldErrors.name)}
                        value={name}
                        onChange={(e) => setName(sanitizePersonNameInput(e.target.value))}
                        placeholder="Иван"
                        autoComplete="given-name"
                        inputMode="text"
                      />
                    </div>

                    <div className="min-w-0">
                      <label className={labelClass()} htmlFor="booking-phone">
                        Телефон
                      </label>
                      <input
                        id="booking-phone"
                        type="tel"
                        className={inputClass(submitted && fieldErrors.phone)}
                        value={phone}
                        onChange={(e) => setPhone(sanitizePhoneInput(e.target.value))}
                        placeholder="+375 29 123-45-67"
                        autoComplete="tel"
                        inputMode="tel"
                      />
                    </div>
                  </div>

                  <div>
                    <label className={labelClass()} htmlFor="booking-note">
                      Примечание
                    </label>
                    {happyHoursOnly ? (
                      <div
                        className={[
                          'flex w-full flex-wrap items-center gap-2 rounded-lg border border-[#d1d5db] bg-[#f0f1f3] px-3 py-2.5',
                          'min-[990px]:px-4 min-[990px]:py-3',
                        ].join(' ')}
                      >
                        <span
                          className="inline-flex shrink-0 select-none items-center rounded-md bg-[#e8f2ff] px-2 py-1 text-[13px] font-semibold text-[#0075FF] min-[990px]:text-[14px]"
                          title="Метка акции — нельзя удалить"
                        >
                          {HAPPY_HOURS_NOTE_TAG}
                        </span>
                        <input
                          id="booking-note"
                          className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[14px] font-medium text-[#002D62] outline-none placeholder:text-[#8b95a8] min-[990px]:text-[15px]"
                          placeholder="Есть какая то просьба?"
                          value={note}
                          onChange={(e) => setNote(sanitizeNoteInput(e.target.value))}
                          maxLength={500 - HAPPY_HOURS_NOTE_TAG.length - 2}
                        />
                      </div>
                    ) : (
                      <input
                        id="booking-note"
                        className={inputClass()}
                        placeholder={NOTE_PLACEHOLDER}
                        value={note}
                        onChange={(e) => tryApplyHappyHoursFromNote(e.target.value)}
                        onBlur={(e) =>
                          tryApplyHappyHoursFromNote(e.target.value, { fromBlur: true })
                        }
                        maxLength={500}
                      />
                    )}
                    {promoCodeHint ? (
                      <p className="mt-1.5 text-[12px] font-medium text-amber-700">{promoCodeHint}</p>
                    ) : null}
                    <SwitchReveal open={happyHoursOnly}>
                      <p className="mt-1.5 text-[12px] text-[#5a6578]">
                        Промокод принят. Дальше только будни и слоты 12:00–15:00, скидка −
                        {happyHoursPromo?.discountPercent ?? 10}%.
                      </p>
                    </SwitchReveal>
                  </div>

                  <div className="grid grid-cols-1 gap-4 min-[700px]:grid-cols-2 min-[700px]:gap-6">
                    <div className="min-w-0">
                      <label className={labelClass()} htmlFor="booking-email">
                        Email для подтверждения
                      </label>
                      <input
                        id="booking-email"
                        type="email"
                        className={inputClass(submitted && fieldErrors.email)}
                        value={email}
                        onChange={(e) => setEmail(sanitizeEmailInput(e.target.value))}
                        placeholder="для кода подтверждения"
                        autoComplete="email"
                        inputMode="email"
                        spellCheck={false}
                      />
                    </div>

                    <div className="min-w-0">
                      <span className={labelClass()}>Оплата</span>
                      <select
                        className={inputClass() + ' cursor-pointer'}
                        value={payment}
                        onChange={(e) => setPayment(e.target.value as 'now' | 'visit')}
                      >
                        <option value="visit">При посещении</option>
                        <option value="now">Сейчас на сайте</option>
                      </select>
                    </div>
                  </div>

                  {/* Способ подтверждения — временно скрыт
                  <div className="min-w-0">
                    <label className={labelClass()} htmlFor="booking-confirm">
                      Способ подтверждения
                    </label>
                    <select ... />
                  </div>
                  */}

                  <p className="text-[16px] font-bold text-[#002D62] min-[990px]:text-[17px]">
                    Стоимость:{' '}
                    {appliedDiscountPercent > 0 && priceBaseByn > priceByn ? (
                      <>
                        <span className="mr-2 font-semibold text-[#8b95a8] line-through">
                          {priceBaseByn} BYN
                        </span>
                        <span>
                          {priceByn} BYN (−{appliedDiscountPercent}%)
                        </span>
                      </>
                    ) : (
                      <>{priceByn} BYN</>
                    )}
                  </p>

                  {bookingError ? (
                    <p className="text-sm font-medium text-red-600">{bookingError}</p>
                  ) : null}

                  <div className="flex flex-col gap-[10px]">
                    <label
                      className={[
                        'flex cursor-pointer gap-3 text-left text-[13px] font-medium leading-snug min-[990px]:text-[14px]',
                        submitted && fieldErrors.consent ? 'text-red-600' : 'text-[#5a6578]',
                      ].join(' ')}
                    >
                      <input
                        type="checkbox"
                        checked={consent}
                        onChange={(e) => setConsent(e.target.checked)}
                        className={[
                          'mt-0.5 h-4 w-4 shrink-0 rounded text-[#0075FF] focus:ring-[#0075FF]',
                          submitted && fieldErrors.consent
                            ? 'border-red-500'
                            : 'border-[#002D62]',
                        ].join(' ')}
                      />
                      <span>
                        Настоящим подтверждаю согласие с{' '}
                        <a
                          href="/documents/privacy"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[#0075FF] underline"
                        >
                          Правилами по обработке персональных данных
                        </a>{' '}
                        и{' '}
                        <a
                          href="/documents/agreement"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[#0075FF] underline"
                        >
                          Офертой
                        </a>
                        .
                      </span>
                    </label>

                    <button
                      type="button"
                      className="w-full rounded-xl bg-[linear-gradient(180deg,#4da3ff_0%,#0075ff_48%,#0050b3_100%)] py-3.5 text-[16px] font-semibold text-white shadow-[0_8px_24px_rgba(0,117,255,0.35)] transition-opacity hover:opacity-95 min-[990px]:py-4 min-[990px]:text-[17px]"
                      onClick={() => {
                        setSubmitted(true)
                        setBookingError('')
                        if (fieldErrors.name) {
                          setBookingError('Укажите корректное имя (минимум 2 символа).')
                          return
                        }
                        if (fieldErrors.phone) {
                          setBookingError('Укажите корректный телефон.')
                          return
                        }
                        if (fieldErrors.email) {
                          setBookingError('Укажите корректный email — на него придёт код.')
                          return
                        }
                        if (fieldErrors.giftCert) {
                          setBookingError('Проверьте номер подарочного сертификата.')
                          return
                        }
                        if (fieldErrors.birthday) {
                          setBookingError('Укажите число и месяц рождения (ДД.ММ).')
                          return
                        }
                        if (fieldErrors.consent) {
                          setBookingError('Нужно согласие на обработку персональных данных.')
                          return
                        }
                        if (fieldErrors.dateTime || !selectedDate || !selectedTime) {
                          setBookingError(
                            describeBookingDateTimeProblem(
                              selectedDate,
                              selectedTime,
                              calendarMap,
                              dateDisableOpts,
                            ) ??
                              'Выберите доступные дату и время полёта. Недоступные дни и занятые слоты выбрать нельзя.',
                          )
                          setDateTimeOpen(true)
                          return
                        }
                        void (async () => {
                          try {
                            const bodyBase = {
                              date: format(selectedDate, 'yyyy-MM-dd'),
                              startTime: selectedTime,
                              name,
                              phone,
                              email,
                              // Бронь с сайта всегда канал «На сайте»
                              paymentMethod: 'ONLINE' as const,
                              comment: isCombo
                                ? composeBookingComment(
                                    note.trim() ? `2в1. ${note.trim()}` : '2в1',
                                    happyHoursOnly,
                                  )
                                : composeBookingComment(note, happyHoursOnly),
                              isBirthdayPromo: birthdayDiscount,
                              isHappyHoursPromo: happyHoursOnly,
                              birthdayDate: birthdayDate || undefined,
                              certificateNumber: hasGiftCert ? giftCertNumber : undefined,
                            }
                            const result = isCombo
                              ? await apiFetch<{ bookingId: string; holdExpiresAt?: string }>(
                                  '/api/public/bookings/combo',
                                  {
                                    method: 'POST',
                                    body: JSON.stringify(bodyBase),
                                  },
                                )
                              : await apiFetch<{ bookingId: string; holdExpiresAt?: string }>(
                                  '/api/public/bookings',
                                  {
                                    method: 'POST',
                                    body: JSON.stringify({
                                      ...bodyBase,
                                      durationMin,
                                      simulatorSlug: aircraft,
                                    }),
                                  },
                                )
                            const holdAt =
                              result.holdExpiresAt ??
                              new Date(Date.now() + 5 * 60_000).toISOString()
                            setBookingId(result.bookingId)
                            setHoldExpiresAt(holdAt)
                            setOtpDigits(OTP_EMPTY())
                            setOtpResendUsed(false)
                            setResendSec(60)
                            persistOtpPending({
                              bookingId: result.bookingId,
                              holdExpiresAt: holdAt,
                              email,
                              otpResendUsed: false,
                            })
                            setWizardStep('otp')
                          } catch (err) {
                            const msg = err instanceof Error ? err.message : ''
                            if (msg.includes('заблокир') || msg.includes('DATE_BLOCKED')) {
                              setBookingError(
                                'Эта дата заблокирована (ТО или закрытие). Выберите другой день.',
                              )
                              setDateTimeOpen(true)
                            } else if (msg.includes('праздник') || msg.includes('DATE_HOLIDAY')) {
                              setBookingError(
                                'В выходные и праздники это предложение недоступно. Выберите будний день.',
                              )
                            } else if (msg.includes('занято') || msg.includes('SLOT_TAKEN') || msg.includes('интервал')) {
                              setBookingError(
                                `Слот занят или слишком близко к другой записи (нужен интервал ${gapMin} мин). Выберите другое время.`,
                              )
                              setSelectedTime(null)
                              setSlotConflictHint(
                                `Нужен интервал ${gapMin} мин между полётами. Выберите другое время.`,
                              )
                              setDateTimeOpen(true)
                            } else if (msg.includes('ТО') || msg.includes('MAINTENANCE')) {
                              setBookingError(msg || 'Выбранный слот недоступен из‑за ТО.')
                              setDateTimeOpen(true)
                            } else {
                              setBookingError(
                                msg ||
                                  'Не удалось создать бронь. Проверьте дату, время и контактные данные.',
                              )
                            }
                          }
                        })()
                      }}
                    >
                      {payment === 'now' ? 'Забронировать и оплатить' : 'Забронировать полет'}
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-col">
                <button
                  type="button"
                  onClick={() => setDateTimeOpen(false)}
                  className="mb-3 self-start text-[14px] font-semibold text-[#0075FF] underline-offset-2 hover:underline min-[990px]:text-[15px]"
                >
                  ← Назад к форме
                </button>
                <div className="grid grid-cols-1 gap-5 md:grid-cols-2 md:gap-6">
                  <div className="min-w-0 md:border-r md:border-[#e5e7eb] md:pr-6">
                    <DayPicker
                      mode="single"
                      selected={selectedDate ?? undefined}
                      defaultMonth={selectedDate ?? moscowCalendarDate()}
                      onSelect={(d) => {
                        setSelectedDate(d ?? null)
                        setSelectedTime(null)
                        setSlotConflictHint('')
                      }}
                      locale={ruRdp}
                      disabled={(date) =>
                        isBookingDateDisabled(date, calendarMap, dateDisableOpts)
                      }
                      fixedWeeks
                      showOutsideDays
                      className="booking-rdp w-full max-w-none [--rdp-accent-color:#0075FF] [--rdp-background-color:#fff]"
                      classNames={dayPickerClassNames}
                      modifiersClassNames={{
                        today: happyHoursOnly && isWeekend(moscowCalendarDate()) ? 'opacity-50' : '',
                      }}
                    />
                  </div>
                  <div className="min-w-0 md:pl-0">
                    <p className="mb-2 text-[13px] font-semibold text-[#002D62] md:sr-only">Время</p>
                    <div className="grid grid-cols-2 gap-2 min-[400px]:grid-cols-3 sm:grid-cols-3 md:grid-cols-2 md:pl-2 lg:grid-cols-3">
                      {(selectedDate
                        ? availableTimeSlots
                        : buildPackedStartSlots({
                            durationMin: isCombo ? 30 : durationMin,
                            gapMin,
                            busy: [],
                          }).filter((t) => (happyHoursOnly ? isHappyHourTime(t) : true))
                      ).map((t) => {
                        const disabled = !selectedDate
                        return (
                          <button
                            key={t}
                            type="button"
                            disabled={disabled}
                            onClick={() => {
                              setSelectedTime(t)
                              setSlotConflictHint('')
                            }}
                            className={[
                              'min-w-0 rounded-full border px-2 py-2.5 text-center text-[13px] font-semibold transition-colors min-[400px]:px-3 min-[400px]:text-[14px] min-[990px]:py-2.5',
                              disabled
                                ? 'cursor-not-allowed border-[#e5e7eb] bg-[#f3f4f6] text-[#9ca3af]'
                                : selectedTime === t
                                  ? 'border-[#0075FF] bg-[#e8f2ff] text-[#0075FF]'
                                  : 'border-[#d1d5db] bg-white text-[#002D62] hover:border-[#0075FF]/45',
                            ].join(' ')}
                          >
                            {t}
                          </button>
                        )
                      })}
                    </div>
                    {slotConflictHint ? (
                      <p className="mt-3 text-[13px] font-medium leading-snug text-red-600">
                        {slotConflictHint}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className="mt-4 border-t border-dotted border-[#0075FF] pt-4 min-[990px]:mt-5 min-[990px]:pt-5">
                  <div className="flex flex-col gap-3 min-[990px]:flex-row min-[990px]:items-center min-[990px]:justify-between">
                    <p
                      className={[
                        'text-[14px] font-semibold min-[990px]:text-[15px]',
                        selectedDate && selectedTime ? 'text-[#002D62]' : 'text-[#8b95a8]',
                      ].join(' ')}
                    >
                      {selectedDate && selectedTime
                        ? formatFooterSummary(selectedDate, selectedTime)
                        : 'Выберите дату и время'}
                    </p>
                    <button
                      type="button"
                      onClick={confirmDateTime}
                      disabled={!selectedDate || !selectedTime}
                      className="w-full rounded-xl bg-[linear-gradient(180deg,#4da3ff_0%,#0075ff_48%,#0050b3_100%)] px-8 py-2.5 text-[15px] font-semibold text-white shadow-[0_6px_20px_rgba(0,117,255,0.35)] disabled:cursor-not-allowed disabled:opacity-50 min-[990px]:w-auto min-[990px]:py-3"
                    >
                      Продолжить
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export default BookingModal
