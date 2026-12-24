<script setup lang="ts">
import { computed, nextTick, ref, onBeforeUnmount, onMounted } from 'vue'
import { DashboardLayout } from '../widgets/dashboard-layout'
import { ActivityEditorModal } from '../features/activity-editor'
import { useMessage, useThemeVars, NButton, NButtonGroup, NCard, NDatePicker, NEmpty, NSpin, NText, NTooltip } from 'naive-ui'
import { useRouter } from 'vue-router'
import {
  Gantt,
  GanttNonWorking,
  type GanttRangeChangeEvent,
  type GanttRowData,
  type GanttTaskEvent,
  type GanttUnit,
  type GanttZoomLevel,
} from '@dizzy_yakov/vue-gantt'
import { format } from 'date-fns'
import { ru } from 'date-fns/locale'
import '@dizzy_yakov/vue-gantt/styles.css'
import { listGanttActivities, getActivityReferences, type GanttActivityItem } from '../entities/activity'
import { listTrainers, type Trainer } from '../entities/trainer'
import {
  listProductionCalendarDays,
  type ProductionCalendarDay,
} from '../entities/production-calendar'
import { ProductionCalendarBands } from '../features/production-calendar-gantt'
import { useAuthStore } from '../stores/auth'
import { toLocalDateString } from '../shared/lib/date'

const CENTRAL_LOCATION_NAME = 'ЦА'

const authStore = useAuthStore()
const router = useRouter()
const message = useMessage()
const themeVars = useThemeVars()
let centralLocationMarkerObserver: MutationObserver | null = null
const isAdmin = computed(() => authStore.profile?.role === 'admin')
const currentTrainerId = computed(() => {
  if (isAdmin.value) return null
  const id = Number(authStore.profile?.id)
  return Number.isInteger(id) && id > 0 ? id : null
})
const loading = ref(true)
const rows = ref<GanttRowData[]>([])
const trainerRecords = ref<Trainer[]>([])
const ganttItems = ref<GanttActivityItem[]>([])
const loadedFrom = ref<string | null>(null)
const loadedTo = ref<string | null>(null)
const productionCalendarDays = ref<ProductionCalendarDay[]>([])
const loadedEventCount = ref(0)
const loadedAssignmentCount = ref(0)
const showActivityEditor = ref(false)
const editingActivityId = ref<number | null>(null)
const zoom = ref('week')
const selectedDate = ref<number>(Date.now())
const ganttRef = ref<{
  scrollToDate: (date: Date | string | number, options?: { align?: 'start' | 'center'; behavior?: ScrollBehavior }) => void
  scrollToToday: (options?: { align?: 'start' | 'center'; behavior?: ScrollBehavior }) => void
} | null>(null)

const initialDate = new Date()
const timelineStart = ref(startOfNavigationRange(initialDate))
const timelineEnd = ref(endOfNavigationRange(initialDate))
const zoomLevels = ref<GanttZoomLevel[]>([
  { id: 'day', label: 'День', tiers: ['month', 'day'], columnWidth: 220 },
  { id: 'week', label: 'Неделя', tiers: ['month', 'day'], columnWidth: 70 },
  { id: 'month', label: 'Месяц', tiers: ['year', 'month'], columnWidth: 80 },
  { id: 'quarter', label: 'Квартал', tiers: ['year', 'month'], columnWidth: 100 },
  { id: 'year', label: 'Год', tiers: ['year', 'month'], columnWidth: 120 },
])


function ganttLabelFormat(date: Date, tier: GanttUnit) {
  if (tier === 'year') return format(date, 'yyyy', { locale: ru })
  if (tier === 'month') {
    const withYear = zoom.value === 'day' || zoom.value === 'week'
    return format(date, withYear ? 'LLLL yyyy' : 'LLLL', { locale: ru })
  }
  if (tier === 'day') return format(date, 'd', { locale: ru })
  return format(date, 'd MMM yyyy', { locale: ru })
}

const ganttTheme = computed<Record<string, string>>(() => ({
  '--gantt-font': themeVars.value.fontFamily,
  '--gantt-color': themeVars.value.textColor2,
  '--gantt-surface': themeVars.value.cardColor,
  '--gantt-grid-color': themeVars.value.borderColor,
  '--gantt-grid-border': `1px solid ${themeVars.value.borderColor}`,
  '--gantt-group-header-bg': themeVars.value.tableHeaderColor,
  '--gantt-group-header-color': themeVars.value.textColor1,
  '--gantt-bar-bg': `color-mix(in srgb, ${themeVars.value.primaryColor} 24%, ${themeVars.value.cardColor})`,
  '--gantt-bar-color': themeVars.value.textColor1,
  '--gantt-progress-bg': themeVars.value.primaryColor,
  '--gantt-group-bar-bg': themeVars.value.dividerColor,
  '--gantt-group-bar-progress-bg': themeVars.value.primaryColor,
  '--gantt-summary-bar-bg': themeVars.value.dividerColor,
  '--gantt-summary-bar-progress-bg': themeVars.value.primaryColor,
  '--gantt-row-hover-bg': themeVars.value.hoverColor,
  '--gantt-today-color': themeVars.value.errorColor,
  '--gantt-today-column-bg': `color-mix(in srgb, ${themeVars.value.errorColor} 7%, transparent)`,
  '--gantt-nonworking-bg': `color-mix(in srgb, ${themeVars.value.textColor3} 10%, transparent)`,
  '--gantt-marker-color': themeVars.value.textColor3,
  '--gantt-tooltip-bg': themeVars.value.popoverColor,
  '--gantt-tooltip-color': themeVars.value.textColor1,
  '--gantt-tooltip-shadow': themeVars.value.boxShadow2,
  '--gantt-bar-height': '70%',
  '--gantt-bar-font-size': '12px',
}))

async function setZoom(level: string) {
  zoom.value = level
  await scrollToToday()
}

function startOfNavigationRange(date: Date) {
  return new Date(date.getFullYear(), 0, 1)
}

function endOfNavigationRange(date: Date) {
  return new Date(date.getFullYear(), 11, 31, 23, 59, 59, 999)
}

async function scrollToDate(timestamp: number) {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return

  await ensureTimelineCovers(date)
  await nextTick()
  requestAnimationFrame(() => {
    ganttRef.value?.scrollToDate(date, { align: 'center', behavior: 'smooth' })
  })
}

async function navigateToToday(behavior: ScrollBehavior) {
  const today = new Date()
  selectedDate.value = today.getTime()
  await ensureTimelineCovers(today)
  await nextTick()
  requestAnimationFrame(() => {
    ganttRef.value?.scrollToToday({ align: 'center', behavior })
  })
}

async function scrollToToday() {
  await navigateToToday('smooth')
}

type ProjectDateFields = {
  start_datetime?: unknown
  end_datetime?: unknown
  start_date?: unknown
  end_date?: unknown
}

type ResolvedProjectRange = {
  start: Date
  end: Date
  displayStart: string
  displayEnd: string
  allDay: boolean
}

function validDateTime(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return null
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function localDateOnly(value: unknown) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate())
  }
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(year, month - 1, day)
  if (
    parsed.getFullYear() !== year
    || parsed.getMonth() !== month - 1
    || parsed.getDate() !== day
  ) return null
  return parsed
}

function formatPeriodDate(value: Date) {
  return format(value, 'dd. MMM', { locale: ru })
}

function resolveProjectRange(item: ProjectDateFields): ResolvedProjectRange | null {
  const timedStart = validDateTime(item.start_datetime)
  const timedEnd = validDateTime(item.end_datetime)
  if (timedStart && timedEnd && timedEnd > timedStart) {
    return {
      start: timedStart,
      end: timedEnd,
      displayStart: formatPeriodDate(timedStart),
      displayEnd: formatPeriodDate(timedEnd),
      allDay: false,
    }
  }

  const allDayStart = localDateOnly(item.start_date)
  const inclusiveEnd = localDateOnly(item.end_date)
  if (!allDayStart || !inclusiveEnd || inclusiveEnd < allDayStart) return null

  const exclusiveEnd = new Date(inclusiveEnd)
  exclusiveEnd.setDate(exclusiveEnd.getDate() + 1)
  return {
    start: allDayStart,
    end: exclusiveEnd,
    displayStart: formatPeriodDate(allDayStart),
    displayEnd: formatPeriodDate(inclusiveEnd),
    allDay: true,
  }
}

function shiftDateString(value: string, days: number) {
  const parsed = localDateOnly(value)
  if (!parsed) return value
  parsed.setDate(parsed.getDate() + days)
  return toLocalDateString(parsed)
}

function mergeGanttItems(incoming: GanttActivityItem[]) {
  const byId = new Map(ganttItems.value.map(item => [item.id, item]))
  for (const item of incoming) byId.set(item.id, item)
  ganttItems.value = Array.from(byId.values())
}

function applyGanttItems() {
  const projectItems = ganttItems.value.filter(item => resolveProjectRange(item))
  loadedAssignmentCount.value = projectItems.filter(item => item.source_type !== 'admin_calendar_event').length
  loadedEventCount.value = new Set(
    projectItems.map(item => item.event_group_id || `row-${item.id}`),
  ).size
  rows.value = buildRows(projectItems, trainerRecords.value)
  void nextTick(scheduleCentralLocationMarkers)
}

function scheduleCentralLocationMarkers() {
  void nextTick(() => {
    observeCentralLocationBars()
    markCentralLocationBars()
    requestAnimationFrame(() => {
      markCentralLocationBars()
      requestAnimationFrame(markCentralLocationBars)
    })
    window.setTimeout(markCentralLocationBars, 100)
    window.setTimeout(markCentralLocationBars, 500)
  })
}

function markCentralLocationBars() {
  const centralTaskIds = new Set(
    ganttItems.value
      .filter(item => item.locations?.name === CENTRAL_LOCATION_NAME)
      .map(item => String(item.id)),
  )

  document.querySelectorAll<HTMLElement>('.gantt-bar[data-id]').forEach((bar) => {
    bar.classList.toggle(
      'gantt-bar-central-location',
      centralTaskIds.has(bar.dataset.id || ''),
    )
  })
}

function observeCentralLocationBars() {
  const root = document.querySelector('.gantt-shell')
  if (!root) return

  centralLocationMarkerObserver?.disconnect()
  centralLocationMarkerObserver = new MutationObserver(() => {
    markCentralLocationBars()
  })
  centralLocationMarkerObserver.observe(root, { childList: true, subtree: true })
  markCentralLocationBars()
}

async function fetchGanttWindow(from: string, to: string) {
  return listGanttActivities({
    from,
    to,
    viewerTrainerId: currentTrainerId.value ?? undefined,
  })
}

async function ensureTimelineCovers(date: Date) {
  let expanded = false
  if (date < timelineStart.value) {
    timelineStart.value = startOfNavigationRange(date)
    expanded = true
  }
  if (date > timelineEnd.value) {
    timelineEnd.value = endOfNavigationRange(date)
    expanded = true
  }
  if (expanded) await loadGanttData({ replace: false })
}

let rangeLoadTimer: ReturnType<typeof setTimeout> | null = null

function onRangeChange(event: GanttRangeChangeEvent) {
  if (event.start < timelineStart.value) timelineStart.value = event.start
  if (event.end > timelineEnd.value) timelineEnd.value = event.end
  if (rangeLoadTimer) clearTimeout(rangeLoadTimer)
  rangeLoadTimer = setTimeout(() => {
    rangeLoadTimer = null
    void loadGanttData({ replace: false })
  }, 120)
}

async function loadGanttData(options: { replace?: boolean; scrollToToday?: boolean } = {}) {
  const replace = options.replace !== false
  const from = toLocalDateString(timelineStart.value)
  const to = toLocalDateString(timelineEnd.value)
  const isFirstLoad = loadedFrom.value == null

  if (isFirstLoad) loading.value = true
  try {
    if (replace || isFirstLoad) {
      const [trainersData, windowItems, productionDays] = await Promise.all([
        listTrainers(),
        fetchGanttWindow(from, to),
        listProductionCalendarDays(),
        getActivityReferences(),
      ])
      trainerRecords.value = trainersData
      productionCalendarDays.value = productionDays
      ganttItems.value = windowItems
      loadedFrom.value = from
      loadedTo.value = to
    } else if (loadedFrom.value && loadedTo.value) {
      const ranges: Array<{ from: string; to: string }> = []
      if (from < loadedFrom.value) {
        ranges.push({ from, to: shiftDateString(loadedFrom.value, -1) })
      }
      if (to > loadedTo.value) {
        ranges.push({ from: shiftDateString(loadedTo.value, 1), to })
      }
      if (ranges.length) {
        const pages = await Promise.all(ranges.map(range => fetchGanttWindow(range.from, range.to)))
        mergeGanttItems(pages.flat())
        if (from < loadedFrom.value) loadedFrom.value = from
        if (to > loadedTo.value) loadedTo.value = to
      }
    }

    applyGanttItems()
  } catch (err: any) {
    message.error('Ошибка загрузки данных Ганта: ' + err.message)
    if (replace || isFirstLoad) {
      ganttItems.value = []
      rows.value = []
    }
  } finally {
    loading.value = false
    if (options.scrollToToday && rows.value.length) {
      await nextTick()
      await navigateToToday('auto')
    }
  }
}

function tooltipValue(task: unknown, key: string) {
  const value = task as { name?: string; meta?: Record<string, unknown> }
  const field = key === 'name' ? value.name : value.meta?.[key]
  return typeof field === 'string' || typeof field === 'number' ? String(field) : ''
}

function summaryRowValue(row: unknown, key: 'name' | 'progress') {
  const value = row as { name?: string; progress?: number }
  return key === 'progress' ? value.progress ?? 0 : value.name ?? ''
}

function summaryRowLabel(row: unknown) {
  const value = row as { id?: string; name?: string }
  if (!value.id?.startsWith('trainer-')) return value.name ?? ''

  const taskCount = rows.value.filter(
    item => item.parentId === value.id && (item.tasks?.length ?? 0) > 0,
  ).length

  return taskCount ? `${value.name}: ${taskCount} задач` : value.name || ''
}

function summaryTooltipItems(row: unknown) {
  const value = row as { id?: string }
  if (!value.id) return []

  const descendantIds = new Set<string>([value.id])
  let changed = true
  while (changed) {
    changed = false
    for (const item of rows.value) {
      if (item.parentId && descendantIds.has(item.parentId) && !descendantIds.has(item.id)) {
        descendantIds.add(item.id)
        changed = true
      }
    }
  }

  const grouped = new Map<string, { name: string; starts: string[]; ends: string[]; count: number }>()
  for (const item of rows.value) {
    if (!descendantIds.has(item.id)) continue
    for (const task of item.tasks || []) {
      const data = task as any
      const name = String(data.name || data.meta?.description || 'Задача')
      const group = grouped.get(name) || { name, starts: [], ends: [], count: 0 }
      if (data.start) group.starts.push(String(data.start))
      if (data.end) group.ends.push(String(data.end))
      group.count += 1
      grouped.set(name, group)
    }
  }

  return Array.from(grouped.values()).map(item => ({
    name: item.name,
    start: item.starts.sort()[0] || '',
    end: item.ends.sort().at(-1) || '',
    count: item.count,
  }))
}

function buildRows(items: any[], trainerRecords: any[]): GanttRowData[] {
  type TrainerTask = {
    task: any
    start: number
    name: string
  }
  type TrainerBucket = {
    id: string
    name: string
    tasks: TrainerTask[]
  }

  const trainers = new Map<string, TrainerBucket>()

  trainerRecords.forEach((trainer: any) => {
    const trainerId = String(trainer.id)
    trainers.set(trainerId, {
      id: `trainer-${trainerId}`,
      name: trainer.full_name || 'Тренер',
      tasks: [],
    })
  })

  items.forEach((item: any, index: number) => {
    const trainerId = String(item.trainer_id ?? `unknown-trainer-${index}`)
    const trainerName = item.trainers?.full_name ?? trainers.get(trainerId)?.name ?? 'Тренер'
    const range = resolveProjectRange(item)

    if (!range) return

    if (!trainers.has(trainerId)) {
      trainers.set(trainerId, {
        id: `trainer-${trainerId}`,
        name: trainerName,
        tasks: [],
      })
    }

    const description = String(item.task_desc || '').trim()
      || item.project_names?.name
      || 'Без описания'
    const projectName = item.project_names?.name
      ?? (item.source_schedule_key ? `График ${item.source_schedule_key}` : 'Без проекта')
    const subName = item.project_sub ? String(item.project_sub) : null
    const itemId = item.id ?? `fallback-${index}`
    const pending = item.approval_status === 'pending' || Boolean(item.pending_change_type)
    const task = {
      id: String(itemId),
      name: pending ? `${description} (на утверждении)` : description,
      start: range.start,
      end: range.end,
      progress: item.progress ?? 0,
      className: pending ? 'gantt-task-pending' : undefined,
      meta: {
        trainerId: Number(trainerId),
        trainer: trainerName,
        project: projectName,
        subproject: subName,
        description,
        activity: item.activity_types?.name || '',
        format: item.delivery_formats?.name || '',
        location: item.locations?.name || '',
        role: item.roles?.name || '',
        start: range.displayStart,
        end: range.displayEnd,
        allDay: range.allDay,
        eventGroupId: item.event_group_id || '',
        approvalStatus: item.approval_status ?? 'approved',
        pendingChangeType: item.pending_change_type ?? '',
      },
    }

    const trainer = trainers.get(trainerId)!
    trainer.tasks.push({
      task,
      start: range.start.getTime(),
      name: description,
    })
  })

  const result: GanttRowData[] = []
  trainers.forEach((trainer) => {
    const tasks = trainer.tasks
      .sort((left, right) => left.start - right.start || left.name.localeCompare(right.name, 'ru'))
      .map(({ task }) => task)

    result.push({
      id: trainer.id,
      name: trainer.name,
      tasks,
    })
  })

  return result
}

function taskTrainerId(task: GanttTaskEvent['task']) {
  const trainerId = task.meta?.trainerId
  return typeof trainerId === 'number' ? trainerId : Number(trainerId)
}

function canEditTask(task: GanttTaskEvent['task']) {
  if (isAdmin.value) return true
  const trainerId = taskTrainerId(task)
  return currentTrainerId.value != null && trainerId === currentTrainerId.value
}

function editTask(event: GanttTaskEvent) {
  const id = Number(event.task.id)
  if (id < 0) {
    message.info('Назначьте тренера или откройте мероприятие в административном календаре для редактирования')
    return
  }
  if (!Number.isInteger(id)) {
    message.warning('Не удалось определить запись активности')
    return
  }
  if (!canEditTask(event.task)) {
    message.info('Вы можете редактировать только свои задачи')
    return
  }
  editingActivityId.value = id
  showActivityEditor.value = true
}

onMounted(() => {
  void nextTick(observeCentralLocationBars)
  loadGanttData({ replace: true, scrollToToday: true })
})

onBeforeUnmount(() => {
  centralLocationMarkerObserver?.disconnect()
  centralLocationMarkerObserver = null
})
</script>

<template>
  <DashboardLayout>
    <div class="mb-6 flex justify-between items-center">
      <div>
        <n-h2 class="!m-0">Гант диаграмма</n-h2>
        <n-text depth="3">
          {{ isAdmin ? 'Задачи тренеров во времени' : 'Просмотр всех задач. Редактировать можно только свои.' }}
        </n-text>
      </div>
      <n-button v-if="isAdmin" type="primary" @click="router.push('/admin/table')">Вернуться к таблице</n-button>
    </div>

    <n-card
      class="gantt-card h-[calc(100vh-150px)]"
      :bordered="true"
      :content-style="{ height: '100%', padding: '16px' }"
    >
      <div v-if="loading" class="h-full flex items-center justify-center">
        <NSpin size="large" description="Загрузка диаграммы…" />
      </div>
      <div v-else class="flex h-full flex-col overflow-hidden">
        <div class="mb-4 flex flex-wrap items-center gap-3">
          <NText depth="3">Масштаб:</NText>
          <NButtonGroup>
            <NButton
              v-for="level in zoomLevels"
              :key="level.id"
              size="small"
              :type="zoom === level.id ? 'primary' : 'default'"
              @click="setZoom(level.id)"
            >
              {{ level.label }}
            </NButton>
          </NButtonGroup>
          <div class="navigation-divider" aria-hidden="true" />
          <NButton size="small" @click="scrollToToday">Сегодня</NButton>
          <NDatePicker
            v-model:value="selectedDate"
            type="date"
            size="small"
            :clearable="false"
            format="dd.MM.yyyy"
            placeholder="Перейти к дате"
            class="date-navigation"
            @update:value="scrollToDate"
          />
          <NText depth="3">
            Событий: {{ loadedEventCount }} · назначений: {{ loadedAssignmentCount }}
          </NText>
          <div class="gantt-legend" aria-label="Обозначения производственного календаря">
            <span><i class="legend-swatch legend-swatch--holiday" />Праздничный день</span>
            <span><i class="legend-swatch legend-swatch--working" />Рабочая суббота</span>
          </div>
        </div>
        <div v-if="rows.length" class="gantt-shell flex-1 min-h-0 overflow-hidden" :style="ganttTheme">
          <Gantt
            ref="ganttRef"
            class="h-full w-full"
            :style="{ minHeight: '0px' }"
            :rows="rows"
            :sidebar-width="200"
            :row-height="70"
            :header-row-height="34"
            :group-header-height="38"
            timeline-mode="infinite"
            :tooltip="true"
            :non-working="true"
            :locale="ru"
            :start-date="timelineStart"
            :end-date="timelineEnd"
            :zoom="zoom"
            :zoom-levels="zoomLevels"
            :label-format="ganttLabelFormat"
            @task-click="editTask"
            @range-change="onRangeChange"
            aria-label="Задачи тренеров по времени"
            height="100%"
            overlap="overlap"
          >
            <template #non-working>
              <GanttNonWorking />
              <ProductionCalendarBands
                :days="productionCalendarDays"
                :from="timelineStart"
                :to="timelineEnd"
              />
            </template>
            <template #summaryBar="{ row, collapsed, left, width }">
              <NTooltip v-if="collapsed" trigger="hover" placement="top">
                <template #trigger>
                  <div
                    class="project-summary-bar"
                    :style="{ left: `${left}px`, width: `${width}px` }"
                  >
                    <div
                      class="project-summary-bar__progress"
                      :style="{ width: `${summaryRowValue(row, 'progress')}%` }"
                    />
                    <span class="project-summary-bar__label">{{ summaryRowLabel(row) }}</span>
                  </div>
                </template>
                <div class="summary-tooltip">
                  <strong>{{ summaryRowLabel(row) }}</strong>
                  <div
                    v-for="item in summaryTooltipItems(row)"
                    :key="item.name"
                    class="summary-tooltip__item"
                  >
                    <span>{{ item.name }}</span>
                    <small>{{ item.start }} — {{ item.end }} · задач: {{ item.count }}</small>
                  </div>
                </div>
              </NTooltip>
              <div
                v-else
                class="project-summary-bracket"
                :style="{ left: `${left}px`, width: `${width}px` }"
              />
            </template>
            <template #tooltip="{ task }">
              <div class="task-tooltip">
                <strong>{{ tooltipValue(task, 'name') }}</strong>
                <span><b>Тренер:</b> {{ tooltipValue(task, 'trainer') }}</span>
                <span v-if="tooltipValue(task, 'project')"><b>Проект:</b> {{ tooltipValue(task, 'project') }}</span>
                <span v-if="tooltipValue(task, 'subproject')"><b>Подпроект:</b> {{ tooltipValue(task, 'subproject') }}</span>
                <span v-if="tooltipValue(task, 'role')"><b>Роль:</b> {{ tooltipValue(task, 'role') }}</span>
                <span v-if="tooltipValue(task, 'activity')"><b>Активность:</b> {{ tooltipValue(task, 'activity') }}</span>
                <span v-if="tooltipValue(task, 'format')"><b>Формат:</b> {{ tooltipValue(task, 'format') }}</span>
                <span v-if="tooltipValue(task, 'location')"><b>Локация:</b> {{ tooltipValue(task, 'location') }}</span>
                <span v-if="tooltipValue(task, 'description')"><b>Описание:</b> {{ tooltipValue(task, 'description') }}</span>
                <span><b>Период:</b> {{ tooltipValue(task, 'start') }} — {{ tooltipValue(task, 'end') }}</span>
                <span v-if="tooltipValue(task, 'pendingChangeType') || tooltipValue(task, 'approvalStatus') === 'pending'">
                  <b>Статус:</b> на утверждении
                </span>
              </div>
            </template>
          </Gantt>
        </div>
        <div v-else class="flex flex-1 items-center justify-center">
          <NEmpty description="Нет проектов с указанными датами" />
        </div>
      </div>
    </n-card>
    <ActivityEditorModal
      v-model:show="showActivityEditor"
      :record-id="editingActivityId"
      :trainer-id="currentTrainerId"
      :can-manage-participants="isAdmin"
      @saved="() => loadGanttData({ replace: true })"
    />
  </DashboardLayout>
</template>

<style scoped>
.gantt-card {
  border-radius: 12px;
}

.gantt-shell {
  background: var(--gantt-surface);
  border: 1px solid var(--gantt-grid-color);
  border-radius: 8px;
}

.navigation-divider {
  width: 1px;
  height: 22px;
  background: v-bind('themeVars.dividerColor');
}

.date-navigation {
  width: 160px;
}

.gantt-legend {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-left: auto;
  color: v-bind('themeVars.textColor3');
  font-size: 12px;
}

.gantt-legend span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.legend-swatch {
  width: 15px;
  height: 11px;
  border-radius: 3px;
}

.legend-swatch--holiday {
  background: rgba(239, 68, 68, .28);
  border: 1px solid rgba(220, 38, 38, .45);
}

.legend-swatch--working {
  background: rgba(234, 179, 8, .32);
  border: 1px solid rgba(202, 138, 4, .5);
}

:deep(.gantt-root) {
  min-height: 0;
  background: var(--gantt-surface);
}

/* Левая и правая границы каждой обычной записи */
:deep(.gantt-bar) {
  container-type: inline-size;
  border-left: 4px solid color-mix(in srgb, var(--gantt-bar-color) 50%, transparent);
  border-right: 4px solid color-mix(in srgb, var(--gantt-bar-color) 50%, transparent);
}

:deep(.gantt-bar__label) {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  min-width: 0;
  overflow: hidden;
  white-space: normal;
  line-height: 1.2;
  margin-inline: 8px;
  padding: 0;
}

@container (width < 48px) {
  :deep(.gantt-bar__label) {
    display: none;
  }
}

.task-tooltip {
  display: flex;
  max-width: 360px;
  flex-direction: column;
  gap: 3px;
  white-space: normal;
}

.task-tooltip strong {
  margin-bottom: 3px;
  font-size: 13px;
}

:deep(.gantt-bar.gantt-bar-central-location) {
  border-left: 4px solid #dc2626;
  border-right: 4px solid #dc2626;
}
:deep(.gantt-bar.gantt-bar-central-location::after) {
  content: '★';
  position: absolute;
  top: -7px;
  right: -3px;
  z-index: 3;
  color: #dc2626;
  font-size: 13px;
  line-height: 1;
  text-shadow: 0 0 1px #fff;
}

.project-summary-bar {
  position: absolute;
  top: 50%;
  height: 60%;
  min-width: 1px;
  overflow: hidden;
  border-radius: var(--gantt-bar-radius, 4px);
  background: var(--gantt-bar-bg);
  color: var(--gantt-bar-color);
  transform: translateY(-50%);
}

.project-summary-bar__progress {
  position: absolute;
  inset: 0 auto 0 0;
  background: var(--gantt-progress-bg);
}

.project-summary-bar__label {
  position: relative;
  z-index: 1;
  display: block;
  overflow: hidden;
  padding: 0 8px;
  font-size: var(--gantt-bar-font-size, 0.8em);
  line-height: calc(var(--gantt-row-height, 42px) * 0.6);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-summary-bracket {
  position: absolute;
  top: 50%;
  height: var(--gantt-summary-bracket-thickness, 2px);
  min-width: 1px;
  background: var(--gantt-summary-bracket-color);
  transform: translateY(-50%);
}

.summary-tooltip {
  display: flex;
  min-width: 220px;
  max-width: 380px;
  flex-direction: column;
  gap: 6px;
}

.summary-tooltip > strong {
  margin-bottom: 2px;
}

.summary-tooltip__item {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.summary-tooltip__item + .summary-tooltip__item {
  border-top: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  padding-top: 6px;
}

.summary-tooltip__item small {
  opacity: 0.75;
}

:deep(.gantt-task-pending) {
  opacity: 0.72;
  outline: 2px dashed color-mix(in srgb, var(--gantt-bar-color) 70%, transparent);
  outline-offset: -2px;
}
</style>
