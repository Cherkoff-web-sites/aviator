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

/**
 * Только ADMIN: выгрузка/загрузка JSON записей дашборда
 * (бэкап перед деплоем + загрузка из Excel→JSON).
 */
export function BookingsJsonIO({ onImported }: { onImported?: () => void }) {
  const inputRef = React.useRef<HTMLInputElement>(null)
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const download = async () => {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const data = await apiFetch<{
        version: number
        kind: string
        exportedAt: string
        bookings: unknown[]
      }>('/api/admin/bookings/export')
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
      setMessage(`Выгружено записей: ${data.bookings?.length ?? 0}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось выгрузить')
    } finally {
      setBusy(false)
    }
  }

  const uploadFile = async (file: File | undefined) => {
    if (!file) return
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const text = await file.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error('Файл не является валидным JSON')
      }
      const confirmed = window.confirm(
        'Загрузка ЗАМЕНИТ все текущие записи на дашборде содержимым JSON.\n\nПродолжить?',
      )
      if (!confirmed) {
        setBusy(false)
        return
      }
      const body =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { ...(parsed as object), mode: 'replace' }
          : { bookings: parsed, mode: 'replace' }
      const result = await apiFetch<ImportResult>('/api/admin/bookings/import', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      setMessage(
        `Загружено: ${result.imported} (пропуск ${result.skipped}). Всего в базе: ${result.total}`,
      )
      onImported?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось загрузить')
    } finally {
      setBusy(false)
      if (inputRef.current) inputRef.current.value = ''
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
      {message ? <p className="text-xs text-emerald-700 dark:text-emerald-400">{message}</p> : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  )
}
