import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const filename = '20261205152734_protect_tool_transfers_and_history.sql';
const migration = await readFile(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8');
const rollback = await readFile(new URL('../supabase/rollback/' + filename, import.meta.url), 'utf8');

test('migration applies RLS to historical names, preserves data and supports rollback', async () => {
  const db = await PGlite.create();
  try {
    // Minimal synthetic schema. The deployed Supabase policies and RPCs are external to this repo.
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as
        'select current_setting(''fixture.user_id'', true)::uuid';
      grant usage on schema auth to authenticated;
      create table employees (id uuid primary key, user_id uuid, name text, active boolean);
      create table tools (
        id uuid primary key default gen_random_uuid(), holder_id uuid, created_at timestamptz default now(),
        name text, manufacturer text, model text, serial_number text, serial_note text, category text,
        photo_path text, label_photo_path text, condition text, registration_status text,
        purchase_date date, warranty_until date, service_due date, notes text
      );
      create table tool_history (tool_id uuid, employee_id uuid, details jsonb, visible boolean);
      create table tool_service_events (tool_id uuid, employee_id uuid, visible boolean);
      grant select on employees, tools, tool_history, tool_service_events to authenticated;
      grant insert, update on tools to authenticated;
      grant update (holder_id) on tools to authenticated;
      alter table employees enable row level security;
      alter table tools enable row level security;
      alter table tool_history enable row level security;
      alter table tool_service_events enable row level security;
      create policy employee_self on employees for select to authenticated using (user_id = auth.uid());
      create policy tool_read on tools for select to authenticated using (name <> 'Hidden');
      create policy tool_insert on tools for insert to authenticated
        with check (auth.uid() = '00000000-0000-0000-0000-000000000001');
      create policy tool_update on tools for update to authenticated
        using (auth.uid() = '00000000-0000-0000-0000-000000000001');
      create policy history_read on tool_history for select to authenticated using (visible);
      create policy service_read on tool_service_events for select to authenticated using (visible);
      insert into employees values
        ('00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000001', 'Active', true),
        ('00000000-0000-0000-0000-000000000012', '00000000-0000-0000-0000-000000000002', 'Former', false),
        ('00000000-0000-0000-0000-000000000013', null, 'Restricted', false),
        ('00000000-0000-0000-0000-000000000014', '00000000-0000-0000-0000-000000000004', 'Reader', true);
      insert into tools (id, name, holder_id) values
        ('00000000-0000-0000-0000-000000000021', 'Visible', '00000000-0000-0000-0000-000000000011'),
        ('00000000-0000-0000-0000-000000000022', 'Hidden', null);
      insert into tool_history values
        ('00000000-0000-0000-0000-000000000021', '00000000-0000-0000-0000-000000000011',
          '{"from":"invalid","to":"00000000-0000-0000-0000-000000000012"}', true),
        ('00000000-0000-0000-0000-000000000021', '00000000-0000-0000-0000-000000000013', '{}', false),
        ('00000000-0000-0000-0000-000000000022', '00000000-0000-0000-0000-000000000013', '{}', true);
      insert into tool_service_events values
        ('00000000-0000-0000-0000-000000000021', '00000000-0000-0000-0000-000000000013', false);
    `);
    const snapshot = () => db.query(`
      select (select jsonb_agg(t order by id) from tools t) as tools,
             (select jsonb_agg(h order by tool_id, employee_id) from tool_history h) as history,
             (select jsonb_agg(s order by tool_id, employee_id) from tool_service_events s) as service
    `);
    const before = (await snapshot()).rows;
    await db.exec(migration);
    assert.deepEqual((await snapshot()).rows, before);
    const visibleId = '00000000-0000-0000-0000-000000000021';
    const hiddenId = '00000000-0000-0000-0000-000000000022';
    await db.exec("set role authenticated; set fixture.user_id = '00000000-0000-0000-0000-000000000001'");
    for (const fn of ['public.get_tool_history_participants', 'vekont_private.tool_history_participants']) {
      const names = async id => (await db.query(`select name from ${fn}($1) order by name`, [id])).rows;
      assert.deepEqual(await names(visibleId), [{name: 'Active'}, {name: 'Former'}]);
      assert.deepEqual(await names(hiddenId), []);
    }
    await assert.rejects(db.exec("select * from vekont_private.resolve_history_names('{}')"), {code: '42501'});
    await assert.rejects(db.exec('update tools set holder_id = null'), {code: '42501'});
    await assert.rejects(db.exec('insert into tools (holder_id) values (null)'), {code: '42501'});
    await db.query("update tools set service_due = '2027-01-01' where id = $1", [visibleId]);
    assert.deepEqual((await db.query('select service_due::text from tools where id = $1', [visibleId])).rows,
      [{service_due: '2027-01-01'}]);
    const inserted = await db.query("insert into tools (name, registration_status) values ('Draft', 'draft') returning holder_id");
    assert.deepEqual(inserted.rows, [{holder_id: null}]);

    // 1.1 submits every editor field together, including both paths, and requests the whole row.
    const fields = ['name','manufacturer','model','serial_number','serial_note','category',
      'purchase_date','warranty_until','service_due','notes','registration_status','photo_path','label_photo_path'];
    const values = ['Legacy','Test','Model','SN',null,'Laser','2026-01-01','2027-01-01',
      '2027-02-02','From 1.1','complete','fixture/tool.jpg','fixture/label.jpg'];
    const params = fields.map((_,i)=>'$'+(i+1));
    const legacy = (await db.query(`insert into tools (${fields}) values (${params}) returning *`, values)).rows[0];
    const updated = (await db.query(`update tools set (${fields}) = (${params})
      where id = $${fields.length+1} returning *`, [...values,legacy.id])).rows[0];
    assert.equal(updated.holder_id,null);
    assert.deepEqual([updated.photo_path,updated.label_photo_path],values.slice(-2));
    await db.exec("set fixture.user_id = '00000000-0000-0000-0000-000000000004'");
    assert.equal((await db.query('select * from public.get_tool_history_participants($1)', [visibleId])).rows.length,2);
    assert.deepEqual((await db.query("update tools set name='Changed' returning id")).rows,[]);
    await assert.rejects(db.exec("insert into tools (name) values ('Forbidden')"), {code:'42501'});
    for (const suffix of ['2','3']) { // Inactive and unlinked accounts.
      await db.exec(`set fixture.user_id = '00000000-0000-0000-0000-00000000000${suffix}'`);
      for (const fn of ['public.get_tool_history_participants','vekont_private.tool_history_participants']) {
        assert.deepEqual((await db.query(`select * from ${fn}($1)`, [visibleId])).rows, []);
      }
    }
    await db.exec('reset role; set role anon');
    await assert.rejects(db.query('select * from public.get_tool_history_participants($1)', [visibleId]), {code: '42501'});
    await db.exec('reset role');
    const beforeRollback = (await snapshot()).rows;
    await db.exec(rollback);
    assert.deepEqual((await snapshot()).rows, beforeRollback);
    await db.exec(migration);
    assert.deepEqual((await snapshot()).rows, beforeRollback);
  } finally {
    await db.close();
  }
});
