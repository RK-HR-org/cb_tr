import { Router } from 'express'
import { requireAuth } from '../middleware/require-auth.mjs'
import { withUserTransaction } from '../db/transaction.mjs'

const TABLE_COLUMNS = Object.freeze({
  trainers: ['id', 'full_name', 'city_id', 'division_id', 'login', 'auth_user_id'],
  roles: ['id', 'name', 'weight'],
  project_types: ['id', 'name', 'weight'],
  project_names: ['id', 'name', 'audit_index', 'weight', 'status_code', 'project_type_id', 'parent_project_id', 'module_position', 'customer', 'lead_methodologist_id', 'target_audience', 'goals', 'short_description', 'duration_days', 'duration_hours', 'participant_count', 'is_in_application_campaign', 'module_gap_value', 'module_gap_unit', 'central_office_format_code', 'main_department_format_code', 'annual_budget_item_id', 'color'],
  activity_types: ['id', 'name', 'description', 'is_active'],
  delivery_formats: ['id', 'name', 'description', 'is_active'],
  recurrence_types: ['id', 'name', 'description', 'is_active'],
  trainer_projects: ['id', 'trainer_id', 'approval_status', 'project_type_id', 'project_main_id', 'project_sub', 'role_id', 'activity_type_id', 'delivery_format_id', 'recurrence_type_id', 'start_datetime', 'end_datetime', 'start_date', 'end_date', 'event_group_id', 'source_type', 'source_file', 'source_schedule_key', 'source_sheet', 'source_range', 'source_event_key', 'is_duplicate', 'task_desc', 'comments'],
  activity_change_requests: ['id', 'trainer_id', 'trainer_project_id', 'change_type', 'status', 'proposed_payload', 'previous_payload', 'submitted_at', 'reviewed_at', 'reviewed_by', 'review_notes', 'result_trainer_project_id'],
  cities: ['id', 'name', 'is_active'],
  locations: ['id', 'name', 'is_active'],
  divisions: ['id', 'name', 'is_active'],
  directions: ['id', 'name', 'description', 'is_active'],
  project_statuses: ['code', 'name', 'sort_order', 'is_active', 'is_terminal'],
  project_delivery_formats: ['code', 'name', 'sort_order', 'is_active'],
  annual_budget_items: ['id', 'name', 'is_active'],
  certification_statuses: ['code', 'name', 'sort_order', 'is_active', 'grants_access'],
  material_types: ['code', 'name', 'sort_order', 'is_active'],
  material_statuses: ['code', 'name', 'sort_order', 'is_active', 'is_complete'],
  trainer_certifications: ['id', 'trainer_id', 'project_id', 'status_code', 'valid_from', 'valid_until', 'notes', 'created_at', 'updated_at'],
  trainer_effective_project_access: ['trainer_id', 'project_id', 'source', 'valid_until'],
  project_materials: ['id', 'project_id', 'type_code', 'status_code', 'title', 'location', 'description', 'created_at', 'updated_at'],
  production_calendar_days: ['id', 'event_date', 'day_type', 'name', 'created_at', 'updated_at'],
  work_norm_settings: ['year', 'training_days_per_trainer_week', 'created_at', 'updated_at'],
  program_schedules: ['id', 'program_project_id', 'start_date', 'gap_value', 'gap_unit', 'calendar_mode', 'source_reference', 'created_at', 'updated_at'],
  program_schedule_modules: ['id', 'schedule_id', 'module_project_id', 'module_position', 'duration_days', 'planned_start_date', 'planned_end_date', 'admin_calendar_event_id', 'created_at'],
  admin_calendar_events: ['id', 'series_id', 'copied_from_event_id', 'trainer_event_group_id', 'program_schedule_id', 'program_schedule_module_id', 'project_main_id', 'activity_type_id', 'delivery_format_id', 'recurrence_type_id', 'location_id', 'title', 'required_trainer_count', 'start_datetime', 'end_datetime', 'start_date', 'end_date', 'recurrence_until', 'occurrence_index', 'description', 'comments', 'created_at', 'updated_at'],
  admin_calendar_event_trainers: ['event_id', 'trainer_id', 'trainer_project_id', 'assigned_at'],
})

const ORDER_COLUMNS = new Set(['id', 'name', 'full_name', 'sort_order', 'start_date', 'start_datetime', 'event_date', 'submitted_at', 'parent_project_id', 'module_position'])
const FILTER_OPERATORS = new Set(['eq', 'in', 'is', 'neq', 'gte', 'lte', 'gt', 'lt'])
const UUID_FIELDS = new Set(['auth_user_id', 'event_group_id', 'series_id', 'source_event_key', 'trainer_event_group_id'])
const NUMERIC_FIELDS = new Set(['duration_hours', 'module_gap_value', 'training_days_per_trainer_week', 'weight'])

const RPC_DEFINITIONS = Object.freeze({
  list_gantt_activities_with_location: { args: [['p_from', 'text'], ['p_to', 'text']], returnsRows: true },
  list_gantt_activities: { args: [['p_from', 'text'], ['p_to', 'text']], returnsRows: true },
  save_project_card: { args: [['p_project_id', 'bigint'], ['p_payload', 'jsonb'], ['p_direction_ids', 'bigint[]']], returnsScalar: true },
  save_trainer_activity: { args: [['p_record_id', 'bigint'], ['p_trainer_id', 'bigint'], ['p_participant_ids', 'bigint[]'], ['p_can_manage_participants', 'boolean'], ['p_payload', 'jsonb']], returnsScalar: false },
  submit_trainer_activity_change: { args: [['p_change_type', 'text'], ['p_trainer_project_id', 'bigint'], ['p_payload', 'jsonb']], returnsScalar: true },
  approve_activity_change: { args: [['p_request_id', 'bigint']], returnsScalar: false },
  reject_activity_change: { args: [['p_request_id', 'bigint'], ['p_notes', 'text']], returnsScalar: false },
  count_pending_activity_change_requests: { args: [], returnsScalar: true, returnsType: 'bigint' },
  sync_admin_calendar_event_trainers: { args: [['p_event_ids', 'bigint[]'], ['p_trainer_ids', 'bigint[]']], returnsScalar: false },
  delete_admin_calendar_events: { args: [['p_event_ids', 'bigint[]']], returnsScalar: true, returnsType: 'integer' },
  delete_admin_calendar_event_future_series: { args: [['p_event_id', 'bigint']], returnsScalar: true, returnsType: 'integer' },
  save_program_schedule: { args: [['p_program_project_id', 'bigint'], ['p_start_date', 'date'], ['p_gap_value', 'integer'], ['p_gap_unit', 'text'], ['p_calendar_mode', 'text'], ['p_modules', 'jsonb']], returnsScalar: true },
})

function safeError(error) {
  return { code: typeof error?.code === 'string' ? error.code : 'DATABASE_ERROR', message: 'Database operation failed' }
}

function errorStatus(error) {
  return typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? 500 : 400
}

function safeDataErrorReason(error) {
  const sqlState = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : undefined
  if (sqlState?.startsWith('08')) return 'postgresql_connection_failure'
  if (sqlState === '42501') return 'postgresql_permission_denied'
  if (sqlState?.startsWith('42')) return 'postgresql_schema_or_query_failure'
  if (sqlState?.startsWith('22')) return 'postgresql_data_error'
  if (sqlState?.startsWith('23')) return 'postgresql_constraint_failure'
  return 'data_operation_failure'
}

function redactDiagnosticText(value) {
  if (typeof value !== 'string') return undefined
  return value
    .replace(/((?:password|passwd|secret|token|authorization|cookie)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\(([^)]*)\)=\(([^)]*)\)/g, '($1)=([redacted])')
    .replace(/'(?:[^']|'')*'/g, "'[redacted]'")
    .slice(0, 1000)
}

function diagnosticField(error, field) {
  return redactDiagnosticText(error?.[field])
}

function logDataDiagnostic(request, error) {
  const body = request.body
  const resource = body?.kind === 'rpc' && typeof body.function === 'string' && Object.hasOwn(RPC_DEFINITIONS, body.function)
    ? `rpc:${body.function}`
    : body?.kind === 'table' && typeof body.table === 'string' && Object.hasOwn(TABLE_COLUMNS, body.table)
      ? `table:${body.table}`
      : 'unknown'
  const operation = body?.kind === 'table' && typeof body.operation === 'string' && /^(select|insert|update|upsert|delete)$/.test(body.operation)
    ? body.operation
    : body?.kind === 'rpc'
      ? 'rpc'
      : 'unknown'
  const sqlState = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : undefined
  const details = {
    stage: 'data-query',
    code: 'DATA_QUERY_FAILED',
    reason: safeDataErrorReason(error),
    resource,
    operation,
    httpStatus: errorStatus(error),
    errorType: error?.constructor?.name || typeof error,
  }
  if (sqlState) details.sqlState = sqlState
  for (const field of ['message', 'detail', 'constraint', 'table', 'schema', 'routine']) {
    const value = diagnosticField(error, field)
    if (value) details[field] = value
  }
  console.error(`[data] ${JSON.stringify(details)}`)
}

function assertTable(table) {
  if (typeof table !== 'string' || !Object.hasOwn(TABLE_COLUMNS, table)) throw new Error('Unsupported data resource')
}

function selectedColumns(table, select) {
  const allowed = TABLE_COLUMNS[table]
  if (!select || select.trim() === '*') return allowed
  if (select.includes('(')) return allowed
  const columns = select.split(',').map((item) => item.trim()).filter(Boolean)
  if (!columns.length || columns.some((column) => !allowed.includes(column))) throw new Error('Unsupported selected column')
  return columns
}

function buildFilters(filters, values, prefix = '') {
  const clauses = []
  for (const filter of filters || []) {
    if (!filter || !allowedColumn(filter.column) || !FILTER_OPERATORS.has(filter.operator)) throw new Error('Unsupported filter')
    if (filter.operator === 'is') {
      clauses.push(`${prefix}${quoteIdentifier(filter.column)} IS ${filter.value === null ? 'NULL' : 'NOT NULL'}`)
      continue
    }
    const value = filter.operator === 'in' ? filter.value : [filter.value]
    if (filter.operator === 'in' && (!Array.isArray(value) || value.length > 1000)) throw new Error('Invalid filter values')
    if (filter.operator === 'in') {
      const placeholders = value.map((item) => {
        values.push(item)
        return `$${values.length}`
      })
      clauses.push(`${prefix}${quoteIdentifier(filter.column)} IN (${placeholders.join(', ')})`)
    } else {
      values.push(filter.value)
      const op = filter.operator === 'eq' ? '=' : filter.operator === 'neq' ? '<>' : filter.operator === 'gte' ? '>=' : filter.operator === 'lte' ? '<=' : filter.operator === 'gt' ? '>' : '<'
      clauses.push(`${prefix}${quoteIdentifier(filter.column)} ${op} $${values.length}`)
    }
  }
  return clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
}

function buildOrFilters(filters, values, prefix = '', hasBaseFilters = false) {
  if (!Array.isArray(filters) || !filters.length) return ''
  const sql = buildFilters(filters, values, prefix).replace(/^ WHERE /, '')
  if (!sql) return ''
  const conjunction = hasBaseFilters ? ' AND ' : ' WHERE '
  return `${conjunction}(${sql.replaceAll(' AND ', ' OR ')})`
}

function allowedColumn(column) {
  return typeof column === 'string' && [...Object.values(TABLE_COLUMNS)].some((columns) => columns.includes(column))
}

function quoteIdentifier(identifier) {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error('Invalid identifier')
  return `"${identifier}"`
}

function isIntegerField(field) {
  return field === 'id'
    || field === 'bigint'
    || field === 'integer'
    || field.endsWith('_id')
    || field === 'duration_days'
    || field === 'module_position'
    || field === 'occurrence_index'
    || field === 'participant_count'
    || field === 'required_trainer_count'
    || field === 'year'
}

function isDateOnlyField(field) {
  return field === 'date' || field.endsWith('_date')
}

function localDateString(value) {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
}

function normalizeDataScalar(value, field) {
  if (value instanceof Date && isDateOnlyField(field)) return localDateString(value)
  if (typeof value !== 'string') return value
  if (UUID_FIELDS.has(field)) return value
  if (isIntegerField(field) && /^-?\d+$/.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed)) return parsed
  }
  if (NUMERIC_FIELDS.has(field) && /^-?(?:\d+\.?\d*|\.\d+)$/.test(value)) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return value
}

function normalizeDataRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || row instanceof Date) return row
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (Array.isArray(value)) return [key, value.map((item) => normalizeDataRow(item))]
    if (value && typeof value === 'object' && !(value instanceof Date)) return [key, normalizeDataRow(value)]
    return [key, normalizeDataScalar(value, key)]
  }))
}

function normalizeDataRows(rows) {
  return rows.map(normalizeDataRow)
}

function relatedSelect(table, request, values) {
  if (typeof request.select !== 'string' || !request.select.includes('(')) return null
  const base = `t.*`
  const relationSql = {
    trainers: `${base}, jsonb_build_object('name', c.name) AS cities, jsonb_build_object('name', d.name) AS divisions FROM public.trainers t LEFT JOIN public.cities c ON c.id = t.city_id LEFT JOIN public.divisions d ON d.id = t.division_id`,
    project_names: `${base}, jsonb_build_object('id', pt.id, 'name', pt.name) AS project_type, jsonb_build_object('id', parent.id, 'name', parent.name) AS parent_project, jsonb_build_object('id', lm.id, 'full_name', lm.full_name) AS lead_methodologist, COALESCE((SELECT jsonb_agg(jsonb_build_object('direction_id', pdl.direction_id, 'directions', jsonb_build_object('name', dir.name))) FROM public.project_direction_links pdl LEFT JOIN public.directions dir ON dir.id = pdl.direction_id WHERE pdl.project_id = t.id), '[]'::jsonb) AS project_direction_links FROM public.project_names t LEFT JOIN public.project_types pt ON pt.id = t.project_type_id LEFT JOIN public.project_names parent ON parent.id = t.parent_project_id LEFT JOIN public.trainers lm ON lm.id = t.lead_methodologist_id`,
    trainer_projects: `${base}, jsonb_build_object('name', pt.name) AS project_types, jsonb_build_object('name', pn.name, 'color', pn.color) AS project_names, jsonb_build_object('name', r.name) AS roles, jsonb_build_object('name', at.name) AS activity_types, jsonb_build_object('name', df.name) AS delivery_formats, jsonb_build_object('name', rt.name) AS recurrence_types FROM public.trainer_projects t LEFT JOIN public.project_types pt ON pt.id = t.project_type_id LEFT JOIN public.project_names pn ON pn.id = t.project_main_id LEFT JOIN public.roles r ON r.id = t.role_id LEFT JOIN public.activity_types at ON at.id = t.activity_type_id LEFT JOIN public.delivery_formats df ON df.id = t.delivery_format_id LEFT JOIN public.recurrence_types rt ON rt.id = t.recurrence_type_id`,
    activity_change_requests: `${base}, jsonb_build_object('full_name', tr.full_name) AS trainers FROM public.activity_change_requests t LEFT JOIN public.trainers tr ON tr.id = t.trainer_id`,
    project_materials: `${base}, jsonb_build_object('name', mt.name) AS material_types, jsonb_build_object('name', ms.name) AS material_statuses FROM public.project_materials t LEFT JOIN public.material_types mt ON mt.code = t.type_code LEFT JOIN public.material_statuses ms ON ms.code = t.status_code`,
    trainer_certifications: `${base}, jsonb_build_object('name', pn.name) AS project_names, jsonb_build_object('name', cs.name, 'grants_access', cs.grants_access) AS certification_statuses FROM public.trainer_certifications t LEFT JOIN public.project_names pn ON pn.id = t.project_id LEFT JOIN public.certification_statuses cs ON cs.code = t.status_code`,
    admin_calendar_events: `${base}, jsonb_build_object('name', pn.name, 'audit_index', pn.audit_index, 'color', pn.color, 'target_audience', pn.target_audience, 'participant_count', pn.participant_count, 'lead_methodologist', jsonb_build_object('full_name', lm.full_name)) AS project_names, jsonb_build_object('name', at.name) AS activity_types, jsonb_build_object('name', df.name) AS delivery_formats, jsonb_build_object('name', rt.name) AS recurrence_types, jsonb_build_object('name', loc.name) AS locations FROM public.admin_calendar_events t LEFT JOIN public.project_names pn ON pn.id = t.project_main_id LEFT JOIN public.trainers lm ON lm.id = pn.lead_methodologist_id LEFT JOIN public.activity_types at ON at.id = t.activity_type_id LEFT JOIN public.delivery_formats df ON df.id = t.delivery_format_id LEFT JOIN public.recurrence_types rt ON rt.id = t.recurrence_type_id LEFT JOIN public.locations loc ON loc.id = t.location_id`,
  }[table]
  if (!relationSql) return null
  let sql = `SELECT ${relationSql}`
  sql += buildFilters(request.filters, values, 't.')
  sql += buildOrFilters(request.or, values, 't.', Array.isArray(request.filters) && request.filters.length > 0)
  const orderClauses = []
  for (const item of request.order || []) {
    if (!ORDER_COLUMNS.has(item.column) || !TABLE_COLUMNS[table].includes(item.column)) throw new Error('Unsupported order column')
    orderClauses.push(`t.${quoteIdentifier(item.column)} ${item.ascending === false ? 'DESC' : 'ASC'} ${item.nullsFirst === true ? 'NULLS FIRST' : item.nullsFirst === false ? 'NULLS LAST' : ''}`.trim())
  }
  if (orderClauses.length) sql += ` ORDER BY ${orderClauses.join(', ')}`
  if (Number.isInteger(request.rangeFrom) && Number.isInteger(request.rangeTo)) {
    values.push(Math.max(0, request.rangeTo - request.rangeFrom + 1), Math.max(0, request.rangeFrom))
    sql += ` LIMIT $${values.length - 1} OFFSET $${values.length}`
  }
  return sql
}

function userContext(auth) {
  const context = { sub: auth.userId, app_metadata: { role: auth.role } }
  if (auth.role === 'trainer') context.app_metadata.trainer_id = auth.trainerId
  return context
}

async function executeTable(client, request) {
  const { table, operation = 'select' } = request
  assertTable(table)
  const values = []
  if (operation === 'select') {
    const columns = selectedColumns(table, request.select)
    const relatedValues = []
    const relationSql = relatedSelect(table, request, relatedValues)
    let sql = relationSql || `SELECT ${columns.map(quoteIdentifier).join(', ')} FROM public.${quoteIdentifier(table)}`
    if (relationSql) {
      if (request.countHead) {
        const countValues = []
        const countFilters = `${buildFilters(request.filters, countValues)}${buildOrFilters(request.or, countValues, '', Array.isArray(request.filters) && request.filters.length > 0)}`
        const count = await client.query(`SELECT count(*)::int AS count FROM public.${quoteIdentifier(table)}${countFilters}`, countValues)
        return { data: null, count: Number(count.rows[0]?.count || 0) }
      }
      const result = await client.query(relationSql, relatedValues)
      if (request.single) return { data: normalizeDataRow(result.rows[0]) || null }
      return { data: normalizeDataRows(result.rows) }
    }
    sql += buildFilters(request.filters, values)
    sql += buildOrFilters(request.or, values, '', Array.isArray(request.filters) && request.filters.length > 0)
    const orderClauses = []
    for (const item of request.order || []) {
      if (!ORDER_COLUMNS.has(item.column) || !TABLE_COLUMNS[table].includes(item.column)) throw new Error('Unsupported order column')
      orderClauses.push(`${quoteIdentifier(item.column)} ${item.ascending === false ? 'DESC' : 'ASC'} ${item.nullsFirst === true ? 'NULLS FIRST' : item.nullsFirst === false ? 'NULLS LAST' : ''}`.trim())
    }
    if (orderClauses.length) sql += ` ORDER BY ${orderClauses.join(', ')}`
    if (Number.isInteger(request.rangeFrom) && Number.isInteger(request.rangeTo)) {
      values.push(Math.max(0, request.rangeTo - request.rangeFrom + 1), Math.max(0, request.rangeFrom))
      sql += ` LIMIT $${values.length - 1} OFFSET $${values.length}`
    }
    if (request.countHead) {
      const countValues = []
      const countFilters = `${buildFilters(request.filters, countValues)}${buildOrFilters(request.or, countValues, '', Array.isArray(request.filters) && request.filters.length > 0)}`
      const count = await client.query(`SELECT count(*)::int AS count FROM public.${quoteIdentifier(table)}${countFilters}`, countValues)
      return { data: null, count: Number(count.rows[0]?.count || 0) }
    }
    const result = await client.query(sql, values)
    if (request.single) return { data: normalizeDataRow(result.rows[0]) || null }
    return { data: normalizeDataRows(result.rows) }
  }

  const payload = request.payload
  const filters = request.filters || []
  if (operation === 'insert' || operation === 'upsert') {
    const rows = Array.isArray(payload) ? payload : [payload]
    if (!rows.length || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('Invalid payload')
    const allowed = new Set(TABLE_COLUMNS[table])
    for (const row of rows) {
      if (Object.keys(row).some((key) => !allowed.has(key))) throw new Error('Unsupported payload column')
    }
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))]
    if (!columns.length) throw new Error('Empty payload')
    const valuesSql = rows.map((row) => `(${columns.map((column) => { values.push(row[column] ?? null); return `$${values.length}` }).join(', ')})`).join(', ')
    const conflict = operation === 'upsert' ? ' ON CONFLICT DO UPDATE SET ' + columns.filter((column) => column !== 'id').map((column) => `${quoteIdentifier(column)} = EXCLUDED.${quoteIdentifier(column)}`).join(', ') : ''
    const result = await client.query(`INSERT INTO public.${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(', ')}) VALUES ${valuesSql}${conflict}${request.returning ? ` RETURNING ${selectedColumns(table, request.select).map(quoteIdentifier).join(', ')}` : ''}`, values)
    return { data: request.returning ? (request.single ? normalizeDataRow(result.rows[0]) : normalizeDataRows(result.rows)) : null, count: result.rowCount ?? null }
  }
  if (operation === 'update') {
    const allowed = new Set(TABLE_COLUMNS[table])
    const columns = Object.keys(payload || {})
    if (!columns.length || columns.some((column) => !allowed.has(column))) throw new Error('Unsupported payload column')
    const set = columns.map((column) => { values.push(payload[column]); return `${quoteIdentifier(column)} = $${values.length}` })
    const where = `${buildFilters(filters, values)}${buildOrFilters(request.or, values, '', filters.length > 0)}`
    const result = await client.query(`UPDATE public.${quoteIdentifier(table)} SET ${set.join(', ')}${where}${request.returning ? ` RETURNING ${selectedColumns(table, request.select).map(quoteIdentifier).join(', ')}` : ''}`, values)
    return { data: request.returning ? (request.single ? normalizeDataRow(result.rows[0]) : normalizeDataRows(result.rows)) : null, count: result.rowCount ?? null }
  }
  if (operation === 'delete') {
    const where = `${buildFilters(filters, values)}${buildOrFilters(request.or, values, '', filters.length > 0)}`
    if (!where.trim()) throw new Error('Delete requires at least one filter')
    const result = await client.query(`DELETE FROM public.${quoteIdentifier(table)}${where}${request.returning ? ' RETURNING id' : ''}`, values)
    return { data: request.returning ? normalizeDataRows(result.rows) : null, count: result.rowCount ?? null }
  }
  throw new Error('Unsupported data operation')
}

async function executeRpc(client, request) {
  const definition = RPC_DEFINITIONS[request.function]
  if (!definition) throw new Error('Unsupported RPC')
  const args = request.args && typeof request.args === 'object' ? request.args : {}
  const values = definition.args.map(([name]) => args[name] ?? null)
  const placeholders = values.map((_, index) => `$${index + 1}`).join(', ')
  const typedPlaceholders = definition.args
    .map(([, type], index) => `$${index + 1}::${type}`)
    .join(', ')
  const call = `public.${quoteIdentifier(request.function)}(${typedPlaceholders})`
  const sql = definition.returnsRows
    ? `SELECT * FROM ${call}`
    : definition.returnsScalar
      ? `SELECT ${call} AS value`
      : `SELECT ${call}`
  const result = await client.query(sql, values)
  if (definition.returnsRows) {
    let rows = result.rows
    if (Number.isInteger(request.rangeFrom) && Number.isInteger(request.rangeTo)) rows = rows.slice(request.rangeFrom, request.rangeTo + 1)
    return { data: normalizeDataRows(rows) }
  }
  if (definition.returnsScalar) return { data: result.rows[0] ? normalizeDataScalar(Object.values(result.rows[0])[0], definition.returnsType || 'value') : null }
  return { data: null }
}

export function createDataRouter() {
  const router = Router()
  router.use(requireAuth)
  router.post('/query', async (request, response, next) => {
    try {
      const body = request.body
      const result = await withUserTransaction(userContext(request.auth), (client) => (
        body?.kind === 'rpc' ? executeRpc(client, body) : executeTable(client, body)
      ))
      response.json(result)
    } catch (error) {
      if (response.headersSent) return next(error)
      logDataDiagnostic(request, error)
      response.status(errorStatus(error)).json({ error: safeError(error) })
    }
  })
  return router
}

export { executeRpc, executeTable, userContext, logDataDiagnostic }
