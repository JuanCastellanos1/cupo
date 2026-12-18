// Security check of supabase/schema.sql against a real Postgres (PGlite, WebAssembly), simulating
// Supabase's anon / authenticated roles. Not part of `node --test` (needs a dependency):
//   npm install --no-save @electric-sql/pglite
//   node supabase/schema-check.mjs
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
const db = new PGlite();
const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
// minimal Supabase stand-ins
await db.exec(`
create role anon nologin; create role authenticated nologin;
create schema auth; create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to anon, authenticated; grant execute on function auth.uid() to anon, authenticated;
grant usage on schema public to anon, authenticated;
-- Supabase default: anon/authenticated get all on new public tables
alter default privileges in schema public grant all on tables to anon, authenticated;
insert into auth.users values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222');
`);
await db.exec(schema);
await db.exec(schema); // re-runnable
await db.exec(`insert into private.admins values ('11111111-1111-1111-1111-111111111111')`);
let pass = 0, fail = 0;
async function as(role, sub, sql) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${sub || ''}', false); set role ${role};`);
  try { return { rows: (await db.query(sql)).rows }; } catch (e) { return { err: e.message }; } finally { await db.exec('reset role'); }
}
function check(name, cond, info) { if (cond) pass++; else { fail++; console.log('FAIL', name, JSON.stringify(info)); } }
const ADMIN = '11111111-1111-1111-1111-111111111111', USER = '22222222-2222-2222-2222-222222222222';
const ok = `insert into public.suggestions (id, kind, route_id, comment, coords) values`;
let r;
r = await as('anon', null, `${ok} ('s-aaaa1','fix','17','hola','[[7.1,-73.12],[7.11,-73.11]]')`); check('anon insert ok', !r.err, r);
r = await as('anon', null, `${ok} ('s-aaaa1','fix','17','dup','[[7.1,-73.12],[7.11,-73.11]]')`); check('dup rejected', /duplicate|unique/.test(r.err), r);
r = await as('anon', null, `insert into public.suggestions (id, kind, route_id, coords, status) values ('s-aaaa2','fix','17','[[7.1,-73.12],[7.11,-73.11]]','accepted')`); check('anon cannot set status', /permission denied/.test(r.err||''), r);
r = await as('anon', null, `${ok} ('s-aaaa3','fix','17','xyz','[[1,2],[3,4]]')`); check('bbox enforced', /check/.test(r.err||''), r);
r = await as('anon', null, `${ok} ('s-aaaa4','fix','17','xyz','[[7.1,-73.12]]')`); check('min 2 points', /check/.test(r.err||''), r);
r = await as('anon', null, `${ok} ('s-aaaa5','fix','17','xyz','"hola"')`); check('non-array coords', /check/.test(r.err||''), r);
r = await as('anon', null, `${ok} ('s-aaaa6','gone','17','ya no','[]')`); check('gone ok', !r.err, r);
r = await as('anon', null, `${ok} ('s-aaaa9','fix','17','  ','[[7.1,-73.12],[7.11,-73.11]]')`); check('description required', /check/.test(r.err||''), r);
r = await as('anon', null, `${ok} ('s-aaaa7','new',null,'xyz','[[7.1,-73.12],[7.11,-73.11]]')`); check('new needs name', /check/.test(r.err||''), r);
r = await as('anon', null, `${ok} ('BAD','fix','17','xyz','[[7.1,-73.12],[7.11,-73.11]]')`); check('id format', /check/.test(r.err||''), r);
r = await as('anon', null, `${ok} ('s-aaaa8','fix','17','${'x'.repeat(1001)}','[[7.1,-73.12],[7.11,-73.11]]')`); check('comment length', /check/.test(r.err||''), r);
r = await as('anon', null, `select * from public.suggestions`); check('anon cannot read', /permission denied/.test(r.err||''), r);
r = await as('anon', null, `update public.suggestions set status='accepted'`); check('anon cannot update', /permission denied/.test(r.err||''), r);
r = await as('anon', null, `delete from public.suggestions`); check('anon cannot delete', /permission denied/.test(r.err||''), r);
r = await as('anon', null, `select * from public.accepted_suggestions()`); check('anon rpc empty', r.rows && r.rows.length === 0, r);
r = await as('anon', null, `select public.cupo_am_admin()`); check('anon no am_admin', /permission denied/.test(r.err||''), r);
r = await as('anon', null, `select * from private.admins`); check('anon no admins table', /permission denied/.test(r.err||''), r);
r = await as('anon', null, `select private.is_admin()`); check('anon no is_admin', /permission denied/.test(r.err||''), r);
r = await as('authenticated', USER, `select * from public.suggestions`); check('user reads nothing', r.rows && r.rows.length === 0, r);
r = await as('authenticated', USER, `update public.suggestions set status='accepted' returning id`); check('user updates nothing', r.rows && r.rows.length === 0, r);
r = await as('authenticated', USER, `delete from public.suggestions returning id`); check('user deletes nothing', r.rows && r.rows.length === 0, r);
r = await as('authenticated', USER, `select public.cupo_am_admin() as a`); check('user not admin', r.rows && r.rows[0].a === false, r);
r = await as('authenticated', USER, `insert into private.admins values ('${USER}')`); check('user cannot self-promote', /permission denied/.test(r.err||''), r);
r = await as('authenticated', ADMIN, `select public.cupo_am_admin() as a`); check('admin is admin', r.rows && r.rows[0].a === true, r);
r = await as('authenticated', ADMIN, `select id, status from public.suggestions order by id`); check('admin reads all', r.rows && r.rows.length === 2 && r.rows.every((x) => x.status === 'pending'), r);
r = await as('authenticated', ADMIN, `update public.suggestions set status='accepted', reviewed_at=now() where id='s-aaaa1' returning id`); check('admin accepts', r.rows && r.rows.length === 1, r);
r = await as('authenticated', ADMIN, `update public.suggestions set comment='hack' where id='s-aaaa1'`); check('admin cannot edit content', /permission denied/.test(r.err||''), r);
r = await as('authenticated', ADMIN, `update public.suggestions set status='weird' where id='s-aaaa1'`); check('status check', /check/.test(r.err||''), r);
r = await as('anon', null, `select id, comment from public.accepted_suggestions()`); check('rpc shows accepted', r.rows && r.rows.length === 1 && r.rows[0].id === 's-aaaa1', r);
r = await as('anon', null, `select review_note from public.accepted_suggestions()`); check('rpc hides review_note', /does not exist/.test(r.err||''), r);
r = await as('authenticated', ADMIN, `delete from public.suggestions where id='s-aaaa6' returning id`); check('admin deletes', r.rows && r.rows.length === 1, r);
// pending cap
await db.exec(`reset role; alter table public.suggestions disable trigger suggestions_before_insert;
  insert into public.suggestions (id, kind, route_id, comment, coords) select 's-cap' || g, 'gone', '17', 'xyz', '[]' from generate_series(1, 1000) g;
  alter table public.suggestions enable trigger suggestions_before_insert;`);
r = await as('anon', null, `${ok} ('s-over1','gone','17','xyz','[]')`); check('pending cap', /demasiadas/.test(r.err||''), r);
console.log(`pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
