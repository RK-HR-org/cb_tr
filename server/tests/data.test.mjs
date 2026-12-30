import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { executeRpc, executeTable } from '../routes/data.mjs'

describe('Data API RPC dispatch', () => {
  it('uses explicit PostgreSQL argument types for the Gantt RPC', async () => {
    let queryText = ''
    const client = {
      async query(text) {
        queryText = text
        return { rows: [] }
      },
    }

    const result = await executeRpc(client, {
      kind: 'rpc',
      function: 'list_gantt_activities_with_location',
      args: { p_from: '2026-01-01', p_to: '2026-12-31' },
    })

    assert.deepEqual(result, { data: [] })
    assert.match(queryText, /"list_gantt_activities_with_location"\(\$1::text, \$2::text\)/)
  })

  it('uses explicit types for JSON, arrays, dates and scalar RPC arguments', async () => {
    const queries = []
    const client = {
      async query(text) {
        queries.push(text)
        return { rows: [{ value: 1 }] }
      },
    }

    await executeRpc(client, {
      kind: 'rpc',
      function: 'save_program_schedule',
      args: {
        p_program_project_id: 1,
        p_start_date: '2026-01-01',
        p_gap_value: 1,
        p_gap_unit: 'days',
        p_calendar_mode: 'workdays',
        p_modules: [],
      },
    })
    await executeRpc(client, {
      kind: 'rpc',
      function: 'save_trainer_activity',
      args: {
        p_record_id: null,
        p_trainer_id: 10,
        p_participant_ids: [10],
        p_can_manage_participants: false,
        p_payload: {},
      },
    })

    assert.match(queries[0], /\$1::bigint, \$2::date, \$3::integer, \$4::text, \$5::text, \$6::jsonb/)
    assert.match(queries[1], /\$1::bigint, \$2::bigint, \$3::bigint\[\], \$4::boolean, \$5::jsonb/)
  })

  it('combines multiple frontend sort clauses into one valid ORDER BY', async () => {
    let queryText = ''
    const client = {
      async query(text) {
        queryText = text
        return { rows: [] }
      },
    }

    await executeTable(client, {
      kind: 'table',
      table: 'project_names',
      select: 'id, name, module_position, parent_project:project_names!parent_project_id (name)',
      order: [
        { column: 'parent_project_id', ascending: true, nullsFirst: true },
        { column: 'module_position', ascending: true, nullsFirst: false },
        { column: 'name' },
      ],
    })

    assert.equal((queryText.match(/ORDER BY/g) || []).length, 1)
    assert.match(queryText, /ORDER BY t\."parent_project_id" ASC NULLS FIRST, t\."module_position" ASC NULLS LAST, t\."name" ASC/)
  })

  it('normalizes PostgreSQL bigint identifiers to the Supabase JSON number contract', async () => {
    const client = {
      async query() {
        return {
          rows: [{
            id: '42',
            project_main_id: '101',
            event_group_id: '4d2f4b50-5c5e-4e4a-9d7e-8c07ac0cc001',
            required_trainer_count: 2,
            project_names: { color: '#2563eb', participant_count: '12' },
          }],
        }
      },
    }

    const result = await executeTable(client, {
      kind: 'table',
      table: 'admin_calendar_events',
      select: 'id, project_main_id, event_group_id, required_trainer_count, project_names (color, participant_count)',
    })

    assert.equal(typeof result.data[0].id, 'number')
    assert.equal(typeof result.data[0].project_main_id, 'number')
    assert.equal(typeof result.data[0].event_group_id, 'string')
    assert.equal(typeof result.data[0].project_names.participant_count, 'number')
  })

  it('serializes PostgreSQL DATE fields as YYYY-MM-DD while preserving timestamps', async () => {
    const client = {
      async query() {
        return {
          rows: [{
            start_date: new Date(2026, 11, 1),
            end_date: new Date(2026, 11, 3),
            event_date: new Date(2027, 0, 1),
            start_datetime: new Date('2026-12-01T09:00:00.000Z'),
          }],
        }
      },
    }

    const result = await executeTable(client, {
      kind: 'table',
      table: 'production_calendar_days',
      select: 'event_date',
    })

    assert.match(result.data[0].event_date, /^\d{4}-\d{2}-\d{2}$/)

    const timestampResult = await executeTable(client, {
      kind: 'table',
      table: 'admin_calendar_events',
      select: 'start_date, end_date, start_datetime',
    })
    assert.match(timestampResult.data[0].start_date, /^\d{4}-\d{2}-\d{2}$/)
    assert.match(timestampResult.data[0].end_date, /^\d{4}-\d{2}-\d{2}$/)
    assert.equal(timestampResult.data[0].start_datetime instanceof Date, true)
  })

  it('generates a valid WHERE clause when only OR filters are provided', async () => {
    let queryText = ''
    let queryValues = []
    const client = {
      async query(text, values) {
        queryText = text
        queryValues = values
        return { rows: Array.from({ length: 9 }, (_, index) => ({ id: index + 1, name: `Location ${index + 1}`, is_active: index !== 8 })) }
      },
    }

    const result = await executeTable(client, {
      kind: 'table',
      table: 'locations',
      select: 'id, name, is_active',
      filters: [],
      or: [
        { column: 'is_active', operator: 'eq', value: true },
        { column: 'id', operator: 'eq', value: 2 },
      ],
      order: [{ column: 'name', ascending: true }],
    })

    assert.match(queryText, /FROM public\."locations" WHERE \("is_active" = \$1 OR "id" = \$2\) ORDER BY "name" ASC/)
    assert.deepEqual(queryValues, [true, 2])
    assert.doesNotMatch(queryText, /(?:= true|= 2)/)
    assert.equal(result.data.length, 9)
  })

  it('accepts a filtered DELETE without a write payload', async () => {
    let queryText = ''
    let queryValues = []
    const client = {
      async query(text, values) {
        queryText = text
        queryValues = values
        return { rows: [], rowCount: 1 }
      },
    }

    const result = await executeTable(client, {
      kind: 'table',
      table: 'trainer_projects',
      operation: 'delete',
      filters: [{
        column: 'event_group_id',
        operator: 'eq',
        value: 'a26f3ee1-74a4-4a33-b849-c981a1d3c19c',
      }],
      order: [],
    })

    assert.equal(result.count, 1)
    assert.match(queryText, /DELETE FROM public\."trainer_projects" WHERE "event_group_id" = \$1/)
    assert.deepEqual(queryValues, ['a26f3ee1-74a4-4a33-b849-c981a1d3c19c'])
  })

  it('rejects an unfiltered DELETE before touching the database', async () => {
    let called = false
    const client = {
      async query() {
        called = true
        return { rows: [] }
      },
    }

    await assert.rejects(
      executeTable(client, {
        kind: 'table',
        table: 'trainer_projects',
        operation: 'delete',
        filters: [],
        order: [],
      }),
      /Delete requires at least one filter/,
    )
    assert.equal(called, false)
  })
})
