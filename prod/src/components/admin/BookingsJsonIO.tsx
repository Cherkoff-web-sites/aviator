import * as React from 'react'
import { Download, Upload } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api'

type ImportResult = {
  ok: boolean
  mode: string
  imported: number
  skipped: number
  total: number
}

type ProgressState = {
  percent: number
  label: string
}

const CHUNK_SIZE = 400

function extractBookings(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { bookings?: unknown }).bookings)) {
    return (parsed as { bookings: unknown[] }).bookings
  }
  return []
}

/**
 * Только ADMIN: выгрузка/загрузка JSON записей дашборда
 * (бэкап перед деплоем + загрузка из Excel→JSON).
 */
export function BookingsJsonIO({ onImported }: { onImported?: () => void }) {
  const inputRef = React.useRef<HTMLInputElement>(null)
  const [busy, setBusy] = React.useState(false)
  const [progress, setProgress] = React.useState<ProgressState | null>(null)
  const [message, setMessage] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const download = async () => {
    setBusy(true)
    setError(null)
    setMessage(null)
    setProgress({ percent: 10, label: 'Запрос выгрузки…' })
    try {
      const data = await apiFetch<{
        version: number
        kind: string
        exportedAt: string
        bookings: unknown[]
      }>('/api/admin/bookings/export')
      setProgress({ percent: 70, label: 'Формирование файла…' })
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json;charset=utf-8',
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      const day = new Date().toISOString().slice(0, 10)
      a.href = url
      a.download = `aviator-bookings-${day}.json`
      a.click()
      URL.revokeObjectURL(url)
      setProgress({ percent: 100, label: 'Готово' })
      setMessage(`Выгружено записей: ${data.bookings?.length ?? 0}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось выгрузить')
      setProgress(null)
    } finally {
      setBusy(false)
      window.setTimeout(() => setProgress(null), 1200)
    }
  }

  const uploadFile = async (file: File | undefined) => {
    if (!file) return
    setBusy(true)
    setError(null)
    setMessage(null)
    setProgress({ percent: 2, label: 'Чтение файла…' })
    try {
      const text = await file.text()
      setProgress({ percent: 8, label: 'Разбор JSON…' })
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error('Файл не является валидным JSON')
      }
      const list = extractBookings(parsed)
      if (!list.length) {
        throw new Error('В файле нет массива bookings')
      }

      const confirmed = window.confirm(
        `Загрузка ЗАМЕНИТ все текущие записи содержимым JSON (${list.length} шт.).\n\nПродолжить?`,
      )
      if (!confirmed) {
        setBusy(false)
        setProgress(null)
        return
      }

      const chunks: unknown[][] = []
      for (let i = 0; i < list.length; i += CHUNK_SIZE) {
        chunks.push(list.slice(i, i + CHUNK_SIZE))
      }

      let totalSkipped = 0
      let lastTotal = 0

      for (let i = 0; i < chunks.length; i++) {
        const isFirst = i === 0
        const isFinal = i === chunks.length - 1
        const doneBefore = i * CHUNK_SIZE
        const pct = Math.min(95, 10 + Math.round((doneBefore / list.length) * 85))
        setProgress({
          percent: pct,
          label: `Загрузка на сервер: ${Math.min(doneBefore + chunks[i].length, list.length)} / ${list.length}`,
        })

        const result = await apiFetch<ImportResult>('/api/admin/bookings/import', {
          method: 'POST',
          body: JSON.stringify({
            version: 1,
            kind: 'aviator-bookings',
            bookings: chunks[i],
            mode: isFirst ? 'replace' : 'merge',
            silent: !isFinal,
            final: isFinal,
          }),
        })
        totalSkipped += result.skipped
        lastTotal = result.total
      }

      setProgress({ percent: 100, label: 'Готово' })
      setMessage(
        `Загружено: ${list.length} (пропуск ${totalSkipped}). Всего в базе: ${lastTotal}`,
      )
      onImported?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось загрузить')
      setProgress(null)
    } finally {
      setBusy(false)
      if (inputRef.current) inputRef.current.value = ''
      window.setTimeout(() => setProgress(null), 1500)
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/20 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-xs text-muted-foreground">
          Записи (JSON): бэкап перед деплоем / загрузка из файла
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 gap-1.5"
          disabled={busy}
          onClick={() => void download()}
        >
          <Download className="size-3.5" />
          Выгрузить JSON
        </Button>
        <input
          ref={inputRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => void uploadFile(e.target.files?.[0])}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 gap-1.5"
          disabled={busy}
          onClick={() => inputRef.current?.click()}
        >
          <Upload className="size-3.5" />
          Загрузить JSON
        </Button>
      </div>

      {progress ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{progress.label}</span>
            <span className="shrink-0 tabular-nums font-medium text-foreground">
              {progress.percent}%
            </span>
          </div>
          <div
            className="h-2 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuenow={progress.percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="h-full rounded-full bg-[#0075FF] transition-[width] duration-300 ease-out"
              style={{ width: `${progress.percent}%` }}
            />
          </div>
        </div>
      ) : null}

      {message ? <p className="text-xs text-emerald-700 dark:text-emerald-400">{message}</p> : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  )
}
