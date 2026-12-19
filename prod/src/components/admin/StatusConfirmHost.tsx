import * as React from 'react'
import { Button } from '@/components/ui/button'
import { useAdminAuth } from '@/contexts/AdminAuthContext'
import { useServerClock } from '@/contexts/ServerClockContext'
import { useLiveData } from '@/hooks/useLiveData'
import { apiFetch, type AdminUser, type ApiBooking } from '@/lib/api'
import { canEditBookings } from '@/lib/admin-access'
import { moscowDateKey, moscowMinutes } from '@/lib/moscow-time'
import { cn } from '@/lib/utils'

function timeToMins(t: string) {
  const [h, m] = t.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

/** WAITING после старта — ждём ручное «клиент пришёл / не пришёл». */
function needsConfirm(row: ApiBooking, todayKey: string, nowMins: number) {
  if (row.status !== 'WAITING') return false
  if (row.date !== todayKey) return false
  return timeToMins(row.startTime) <= nowMins
}

function StatusConfirmCard({
  booking,
  pilots,
  shifts,
  stackIndex,
  morePending,
  onDone,
}: {
  booking: ApiBooking
  pilots: AdminUser[]
  shifts: { userId: string; simulatorSlug: string; date: string }[]
  stackIndex: number
  /** Сколько ещё окон ждёт после текущего; 0 — счётчик скрыт. */
  morePending: number
  onDone: () => void
}) {
  const [status, setStatus] = React.useState<'CONFIRMED' | 'CANCELLED'>('CONFIRMED')
  const [pilotUserId, setPilotUserId] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const orderedPilots = React.useMemo(() => {
    const list = [...pilots]
    const onShift = new Set(shifts.map((s) => s.userId))
    const onThisSim = new Set(
      shifts.filter((s) => s.simulatorSlug === booking.simulatorSlug).map((s) => s.userId),
    )
    list.sort((a, b) => {
      const aSim = onThisSim.has(a.id) ? 0 : onShift.has(a.id) ? 1 : 2
      const bSim = onThisSim.has(b.id) ? 0 : onShift.has(b.id) ? 1 : 2
      if (aSim !== bSim) return aSim - bSim
      return a.fullName.localeCompare(b.fullName, 'ru')
    })
    return list
  }, [pilots, shifts, booking.simulatorSlug])

  React.useEffect(() => {
    setStatus('CONFIRMED')
    const preferred =
      booking.pilotUserId ||
      shifts.find((s) => s.simulatorSlug === booking.simulatorSlug)?.userId ||
      orderedPilots[0]?.id ||
      ''
    setPilotUserId(preferred)
  }, [booking.id, booking.pilotUserId, booking.simulatorSlug, orderedPilots, shifts])

  const confirm = async () => {
    if (status === 'CONFIRMED' && !pilotUserId) return
    setBusy(true)
    try {
      await apiFetch(`/api/admin/bookings/${booking.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status,
          pilotUserId: status === 'CONFIRMED' ? pilotUserId : null,
        }),
      })
      onDone()
    } finally {
      setBusy(false)
    }
  }

  const simLabel = booking.simulatorSlug === 'mi-2' ? 'Ми-2' : 'Boeing 737'
  const pilotDisabled = status === 'CANCELLED'
  const canSave = status === 'CANCELLED' || Boolean(pilotUserId)

  return (
    <div
      className={cn(
        'pointer-events-auto absolute right-4 top-4 w-[min(100vw-2rem,360px)] rounded-xl border border-border bg-background p-4 shadow-2xl',
      )}
      style={{
        // только вниз — без сдвига вправо
        transform: `translateY(${stackIndex * 10}px)`,
        zIndex: 220 - stackIndex,
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`status-confirm-${booking.id}`}
    >
      <h3
        id={`status-confirm-${booking.id}`}
        className="flex items-baseline gap-2 text-sm font-semibold text-foreground"
      >
        {morePending > 0 ? (
          <span className="tabular-nums text-muted-foreground" aria-label={`Ещё ${morePending}`}>
            +{morePending}
          </span>
        ) : null}
        <span>Клиент пришёл?</span>
      </h3>
      <p className="mt-1 text-xs leading-snug text-muted-foreground">
        {booking.name} · {booking.startTime}–{booking.endTime} · {simLabel}
        <br />
        Окно нельзя закрыть без действия. Дальше статусы сменятся автоматически.
      </p>
      <div className="mt-3 flex flex-col gap-3">
        <label className="text-sm">
          <span className="text-muted-foreground">Действие *</span>
          <select
            className="mt-1 flex h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={status}
            onChange={(e) => setStatus(e.target.value as 'CONFIRMED' | 'CANCELLED')}
          >
            <option value="CONFIRMED">Подтверждена (клиент пришёл)</option>
            <option value="CANCELLED">Отменён (не пришёл)</option>
          </select>
        </label>
        <label className="text-sm">
          <span className="text-muted-foreground">
            Пилот *{pilotDisabled ? ' (недоступно при отмене)' : ''}
          </span>
          <select
            className="mt-1 flex h-9 w-full rounded-md border bg-background px-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
            value={pilotDisabled ? '' : pilotUserId}
            disabled={pilotDisabled}
            onChange={(e) => setPilotUserId(e.target.value)}
          >
            <option value="">Выберите пилота</option>
            {orderedPilots.map((p) => (
              <option key={p.id} value={p.id}>
                {p.fullName}
                {shifts.some((s) => s.userId === p.id && s.simulatorSlug === booking.simulatorSlug)
                  ? ' · смена'
                  : shifts.some((s) => s.userId === p.id)
                    ? ' · на смене'
                    : ''}
              </option>
            ))}
          </select>
        </label>
        <Button
          type="button"
          className="w-full"
          disabled={busy || !canSave}
          onClick={() => void confirm()}
        >
          Сохранить
        </Button>
      </div>
    </div>
  )
}

export default function StatusConfirmHost() {
  const { session } = useAdminAuth()
  const canEdit = session ? canEditBookings(session.role) : false
  const { now: effectiveNow } = useServerClock()
  const todayKey = moscowDateKey(effectiveNow)

  const { data: rows, reload } = useLiveData(
    () => apiFetch<ApiBooking[]>(`/api/admin/bookings?date=${todayKey}`),
    [todayKey],
  )

  React.useEffect(() => {
    const t = window.setInterval(() => {
      void reload()
    }, 15_000)
    return () => window.clearInterval(t)
  }, [reload])

  const { data: pilots } = useLiveData(
    () => (canEdit ? apiFetch<AdminUser[]>('/api/admin/pilots') : Promise.resolve([])),
    [canEdit],
  )

  const monthKey = todayKey.slice(0, 7)
  const { data: shifts } = useLiveData(
    () =>
      canEdit
        ? apiFetch<{ userId: string; simulatorSlug: string; date: string }[]>(
            `/api/admin/staff-shifts?month=${monthKey}`,
          )
            .then((list) => list.filter((s) => s.date === todayKey))
            .catch(() => [])
        : Promise.resolve([]),
    [canEdit, todayKey, monthKey],
  )

  const queue = React.useMemo(() => {
    const nowMins = moscowMinutes(effectiveNow)
    return (rows ?? [])
      .filter((r) => needsConfirm(r, todayKey, nowMins))
      .sort((a, b) => a.startTime.localeCompare(b.startTime))
  }, [rows, todayKey, effectiveNow])

  if (!canEdit || queue.length === 0) return null

  return (
    <div className="pointer-events-none fixed inset-0 z-[210] overflow-hidden">
      {queue.map((booking, i) => (
        <StatusConfirmCard
          key={booking.id}
          booking={booking}
          pilots={pilots ?? []}
          shifts={shifts ?? []}
          stackIndex={i}
          morePending={i === 0 ? queue.length - 1 : 0}
          onDone={() => void reload()}
        />
      ))}
    </div>
  )
}
