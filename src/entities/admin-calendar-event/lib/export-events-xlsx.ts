import * as XLSX from 'xlsx'
import {
  dateOnlyTimestamp,
  formatDateOnly,
  formatDateTime,
  parseLocalDate,
} from '../../../shared/lib/date'
import type { AdminCalendarEventListItem } from '../model/types'

export const DEFAULT_ADMIN_EVENTS_EXPORT_YEAR = 2027

const EXPORT_COLUMNS = [
  'Индекс',
  'Событие',
  'Дата начала',
  'Дата окончания',
  'Количество дней',
  'Количество тренеров',
  'Формат',
] as const

const ORG_EXPORT_COLUMNS = [...EXPORT_COLUMNS, 'Тренеры', 'Локация'] as const

const MS_PER_DAY = 86400000

function getEventStartYear(event: AdminCalendarEventListItem): number | null {
  if (event.start_date) {
    return Number.parseInt(event.start_date.slice(0, 4), 10)
  }
  if (event.start_datetime) {
    return new Date(event.start_datetime).getFullYear()
  }
  return null
}

function getEventSortKey(event: AdminCalendarEventListItem): number {
  if (event.start_datetime) {
    return new Date(event.start_datetime).getTime()
  }
  if (event.start_date) {
    return dateOnlyTimestamp(event.start_date) ?? Number.MAX_SAFE_INTEGER
  }
  return Number.MAX_SAFE_INTEGER
}

function countInclusiveCalendarDays(start: Date, end: Date): number {
  const startDay = new Date(start.getFullYear(), start.getMonth(), start.getDate())
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate())
  return Math.max(1, Math.round((endDay.getTime() - startDay.getTime()) / MS_PER_DAY) + 1)
}

function eventExportSchedule(event: AdminCalendarEventListItem): {
  start: string
  end: string
  days: number
} {
  if (event.start_datetime) {
    const start = new Date(event.start_datetime)
    const end = event.end_datetime ? new Date(event.end_datetime) : start
    return {
      start: formatDateTime(start),
      end: formatDateTime(end),
      days: countInclusiveCalendarDays(start, end),
    }
  }

  if (event.start_date) {
    const start = parseLocalDate(event.start_date)
    const end = parseLocalDate(event.end_date ?? event.start_date)
    if (!start || !end) {
      return { start: '-', end: '-', days: 1 }
    }
    return {
      start: formatDateOnly(event.start_date),
      end: formatDateOnly(event.end_date ?? event.start_date),
      days: countInclusiveCalendarDays(start, end),
    }
  }

  return { start: '-', end: '-', days: 1 }
}

export function filterAdminEventsForYear(
  events: AdminCalendarEventListItem[],
  year: number,
): AdminCalendarEventListItem[] {
  return events
    .filter(event => getEventStartYear(event) === year)
    .sort((left, right) => getEventSortKey(left) - getEventSortKey(right))
}

export function downloadAdminEventsXlsx(
  events: AdminCalendarEventListItem[],
  year = DEFAULT_ADMIN_EVENTS_EXPORT_YEAR,
): number {
  const rows = filterAdminEventsForYear(events, year).map(event => {
    const schedule = eventExportSchedule(event)
    return {
      'Индекс': event.project_names?.audit_index?.trim() || '-',
      'Событие': event.title,
      'Дата начала': schedule.start,
      'Дата окончания': schedule.end,
      'Количество дней': schedule.days,
      'Количество тренеров': event.required_trainer_count,
      'Формат': event.delivery_formats?.name?.trim() || '-',
      'Локация': event.locations?.name?.trim() || '-',
    }
  })

  const worksheet = XLSX.utils.json_to_sheet(rows, { header: [...EXPORT_COLUMNS, 'Локация'] })
  worksheet['!cols'] = [
    { wch: 10 },
    { wch: 40 },
    { wch: 18 },
    { wch: 18 },
    { wch: 16 },
    { wch: 22 },
    { wch: 24 },
    { wch: 28 },
  ]

  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Мероприятия')
  XLSX.writeFile(workbook, `meropriyatiya-${year}.xlsx`)

  return rows.length
}

export function downloadAdminEventsOrgXlsxLegacy(
  events: AdminCalendarEventListItem[],
  trainerNamesByEventId: ReadonlyMap<number, string[]>,
  year = DEFAULT_ADMIN_EVENTS_EXPORT_YEAR,
): number {
  const rows = filterAdminEventsForYear(events, year).map(event => {
    const schedule = eventExportSchedule(event)
    return {
      'Индекс': event.project_names?.audit_index?.trim() || '-',
      'Событие': event.title,
      'Дата начала': schedule.start,
      'Дата окончания': schedule.end,
      'Количество дней': schedule.days,
      'Количество тренеров': event.required_trainer_count,
      'Формат': event.delivery_formats?.name?.trim() || '-',
      'Тренеры': trainerNamesByEventId.get(event.id)?.join(', ') || '-',
      'Локация': event.locations?.name?.trim() || '-',
    }
  })

  const worksheet = XLSX.utils.json_to_sheet(rows, { header: [...ORG_EXPORT_COLUMNS] })
  worksheet['!cols'] = [
    { wch: 10 },
    { wch: 40 },
    { wch: 18 },
    { wch: 18 },
    { wch: 16 },
    { wch: 22 },
    { wch: 24 },
    { wch: 40 },
    { wch: 28 },
  ]

  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Мероприятия')
  XLSX.writeFile(workbook, `meropriyatiya-org-${year}.xlsx`)

  return rows.length
}

const ORG_EXPORT_COLUMNS_V2 = [
  'ФИО организатор',
  'ФИО руководителя проекта/программы/куратора модуля',
  'ФИО 1 тренера',
  'ФИО 2 тренера',
  'Код программы',
  'Программа',
  'Отв. за организацию (Управление организации мероприятий (УОМ), Организационный отдел (ОО), ГУ (выбрать ГУ по ЦФО, ДГУ, СГУ, СЗГУ, УГУ, ЮГУ, ВВГУ))',
  'Формат',
  'Дата начала',
  'Дата окончания',
  'Время начала',
  'Время завершения',
  'Длительность, дни',
  'Длительность, часы',
  'Целевая аудитория',
  'Численность группы (чел.)',
  'Примечание',
  'Дата корректировки',
  'Суть корректировки',
  'Внесено в ПГЦО',
  'Локация',
] as const

function exportDate(value: string | null): string {
  if (!value) return ''
  if (!value.includes('T')) return formatDateOnly(value)
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const localDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return formatDateOnly(localDate)
}

function exportTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? ''
    : `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function downloadAdminEventsOrgXlsx(
  events: AdminCalendarEventListItem[],
  trainerNamesByEventId: ReadonlyMap<number, string[]>,
  year = DEFAULT_ADMIN_EVENTS_EXPORT_YEAR,
): number {
  const rows = filterAdminEventsForYear(events, year).map(event => {
    const schedule = eventExportSchedule(event)
    const trainers = trainerNamesByEventId.get(event.id) || []
    const start = event.start_datetime ? new Date(event.start_datetime) : null
    const end = event.end_datetime ? new Date(event.end_datetime) : null
    const durationHours = start && end
      ? Math.round(((end.getTime() - start.getTime()) / 3600000) * 100) / 100
      : ''

    return {
      'ФИО организатор': '',
      'ФИО руководителя проекта/программы/куратора модуля': event.project_names?.lead_methodologist?.full_name?.trim() || '',
      'ФИО 1 тренера': trainers[0] || '',
      'ФИО 2 тренера': trainers[1] || '',
      'Код программы': event.project_names?.audit_index?.trim() || '',
      'Программа': event.project_names?.name?.trim() || '',
      'Отв. за организацию (Управление организации мероприятий (УОМ), Организационный отдел (ОО), ГУ (выбрать ГУ по ЦФО, ДГУ, СГУ, СЗГУ, УГУ, ЮГУ, ВВГУ))': '',
      'Формат': event.delivery_formats?.name?.trim() || '',
      'Дата начала': event.start_datetime ? exportDate(start?.toISOString() || null) : exportDate(event.start_date),
      'Дата окончания': event.end_datetime ? exportDate(end?.toISOString() || null) : exportDate(event.end_date),
      'Время начала': event.start_datetime ? exportTime(event.start_datetime) : '',
      'Время завершения': event.end_datetime ? exportTime(event.end_datetime) : '',
      'Длительность, дни': schedule.days,
      'Длительность, часы': durationHours,
      'Целевая аудитория': event.project_names?.target_audience?.trim() || '',
      'Численность группы (чел.)': event.project_names?.participant_count ?? '',
      'Примечание': '',
      'Дата корректировки': '',
      'Суть корректировки': '',
      'Внесено в ПГЦО': '',
      'Локация': event.locations?.name?.trim() || '',
    }
  })

  const worksheet = XLSX.utils.json_to_sheet(rows, { header: [...ORG_EXPORT_COLUMNS_V2] })
  worksheet['!cols'] = ORG_EXPORT_COLUMNS_V2.map(() => ({ wch: 22 }))
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Мероприятия')
  XLSX.writeFile(workbook, `meropriyatiya-org-${year}.xlsx`)
  return rows.length
}
