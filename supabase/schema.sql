-- Cupo: sugerencias de rutas de la comunidad.
-- Pegar COMPLETO en Supabase > SQL Editor > New query > Run. Se puede volver a ejecutar sin perder datos.
--
-- Quién puede hacer qué (lo hace cumplir la base de datos, no la página):
--   * Cualquier visitante (clave pública): solo ENVIAR una sugerencia nueva, siempre como "pendiente".
--     No puede leer, cambiar ni borrar ninguna.
--   * Cualquier visitante: leer las sugerencias ACEPTADAS (solo los campos que muestra la app),
--     a través de la función accepted_suggestions().
--   * Las cuentas de private.admins (tú): leer todas, aceptar, rechazar y borrar.
-- Cualquier otra cuenta que inicie sesión con Google se trata igual que un visitante.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to anon, authenticated;

-- ---------------------------------------------------------------- administradores
create table if not exists private.admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  added_at timestamptz not null default now()
);
revoke all on private.admins from public, anon, authenticated;
alter table private.admins enable row level security; -- no policies: only security definer functions read it

create or replace function private.is_admin()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from private.admins where user_id = (select auth.uid()));
$$;
revoke all on function private.is_admin() from public, anon;
grant execute on function private.is_admin() to authenticated;

-- ---------------------------------------------------------------- validación del recorrido
-- Lista de [lat, lng] dentro del área metropolitana (mismos límites que js/suggest-core.js).
create or replace function public.cupo_coords_ok(c jsonb, k text)
returns boolean
language plpgsql immutable
set search_path = ''
as $$
declare p jsonb;
begin
  if k = 'gone' then return c = '[]'::jsonb; end if;
  if jsonb_typeof(c) <> 'array' or jsonb_array_length(c) not between 2 and 3000 then return false; end if;
  for p in select value from jsonb_array_elements(c) loop
    if jsonb_typeof(p) <> 'array' or jsonb_array_length(p) <> 2
       or jsonb_typeof(p -> 0) <> 'number' or jsonb_typeof(p -> 1) <> 'number' then return false; end if;
    if (p ->> 0)::float8 not between 6.85 and 7.25 or (p ->> 1)::float8 not between -73.30 and -72.95 then return false; end if;
  end loop;
  return true;
end;
$$;

-- Visitors' inserts run this check, so they need to be able to call it (new projects may not grant it by default).
grant execute on function public.cupo_coords_ok(jsonb, text) to anon, authenticated;
grant usage on schema public to anon, authenticated;

-- ---------------------------------------------------------------- tabla
create table if not exists public.suggestions (
  id             text primary key check (id ~ '^s-[a-z0-9]{4,16}$'),
  created_at     timestamptz not null default now(),
  client_created text check (char_length(client_created) <= 40),
  kind           text not null check (kind in ('fix', 'new', 'gone')),
  route_id       text check (char_length(route_id) <= 20),
  data_version   text check (char_length(data_version) <= 40),
  code           text not null default '' check (char_length(code) <= 12),
  name           text not null default '' check (char_length(name) <= 120),
  company        text not null default '' check (char_length(company) <= 80),
  loop           boolean not null default false,
  comment        text not null default '' check (char_length(comment) <= 1000),
  coords         jsonb not null default '[]'::jsonb,
  status         text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  reviewed_at    timestamptz,
  review_note    text not null default '' check (char_length(review_note) <= 500),
  constraint suggestions_kind_fields check (
    (kind in ('fix', 'gone') and route_id is not null) or (kind = 'new' and name <> '')),
  constraint suggestions_coords_ok check (public.cupo_coords_ok(coords, kind)),
  -- the person's own description of the change (shown next to the route)
  constraint suggestions_comment_required check (char_length(btrim(comment)) >= 3)
);
do $$ begin
  alter table public.suggestions add constraint suggestions_comment_required check (char_length(btrim(comment)) >= 3) not valid;
exception when duplicate_object then null; end $$;
create index if not exists suggestions_status_idx on public.suggestions (status, created_at desc);

-- Una sugerencia nueva siempre entra como pendiente, con la hora del servidor.
-- Tope de pendientes para que nadie llene la base de datos con basura.
create or replace function private.suggestions_before_insert()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if (select count(*) from public.suggestions where status = 'pending') >= 1000 then
    raise exception 'Hay demasiadas sugerencias pendientes. Intenta más tarde.';
  end if;
  new.status := 'pending';
  new.reviewed_at := null;
  new.review_note := '';
  new.created_at := now();
  return new;
end;
$$;
revoke all on function private.suggestions_before_insert() from public, anon, authenticated;
drop trigger if exists suggestions_before_insert on public.suggestions;
create trigger suggestions_before_insert before insert on public.suggestions
  for each row execute function private.suggestions_before_insert();

-- ---------------------------------------------------------------- permisos y reglas (RLS)
alter table public.suggestions enable row level security;
revoke all on public.suggestions from public, anon, authenticated;
grant insert (id, client_created, kind, route_id, data_version, code, name, company, loop, comment, coords)
  on public.suggestions to anon, authenticated;
grant select, delete on public.suggestions to authenticated;
grant update (status, reviewed_at, review_note) on public.suggestions to authenticated;

drop policy if exists "enviar sugerencia" on public.suggestions;
create policy "enviar sugerencia" on public.suggestions
  for insert to anon, authenticated
  with check (status = 'pending');

drop policy if exists "admin lee" on public.suggestions;
create policy "admin lee" on public.suggestions
  for select to authenticated
  using ((select private.is_admin()));

drop policy if exists "admin revisa" on public.suggestions;
create policy "admin revisa" on public.suggestions
  for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

drop policy if exists "admin borra" on public.suggestions;
create policy "admin borra" on public.suggestions
  for delete to authenticated
  using ((select private.is_admin()));

-- ---------------------------------------------------------------- funciones públicas
-- Lo que la app muestra a todos: solo las aceptadas y solo estos campos.
create or replace function public.accepted_suggestions()
returns table (id text, kind text, route_id text, code text, name text, company text,
               loop boolean, comment text, coords jsonb, reviewed_at timestamptz)
language sql stable security definer
set search_path = ''
as $$
  select s.id, s.kind, s.route_id, s.code, s.name, s.company, s.loop, s.comment, s.coords, s.reviewed_at
  from public.suggestions s
  where s.status = 'accepted'
  order by s.reviewed_at nulls first, s.created_at;
$$;
revoke all on function public.accepted_suggestions() from public;
grant execute on function public.accepted_suggestions() to anon, authenticated;

-- El panel la usa para saber si la cuenta con la que entraste es administradora.
create or replace function public.cupo_am_admin()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select private.is_admin();
$$;
revoke all on function public.cupo_am_admin() from public, anon;
grant execute on function public.cupo_am_admin() to authenticated;

-- ---------------------------------------------------------------- hacerte administrador
-- 1. Entra una vez al panel (admin.html) con tu cuenta de Google. El panel te muestra tu id.
-- 2. Ejecuta esta línea aquí con ese id (sin las llaves):
--      insert into private.admins (user_id) values ('{TU-ID}');
-- 3. En Authentication > Sign In / Providers desactiva "Allow new users to sign up",
--    para que nadie más pueda crear cuentas.
