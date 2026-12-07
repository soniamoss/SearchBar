-- Recreates the pieces of a real Supabase project that our schema depends on,
-- so supabase/schema.sql can run unchanged in a plain Postgres container.

-- API roles (same names Supabase uses). PostgREST logs in as `authenticator`
-- and switches to whichever role the request's JWT names.
create role anon          nologin noinherit;
create role authenticated nologin noinherit;
create role service_role  nologin noinherit bypassrls;   -- service key ignores RLS, like Supabase
create role authenticator login noinherit password 'authenticator_pw';
grant anon, authenticated, service_role to authenticator;

-- Minimal auth schema: auth.users and auth.uid() (reads the JWT's "sub").
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claims', true)::json ->> 'sub', '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
