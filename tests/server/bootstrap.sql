-- Only for an empty, disposable PostgreSQL cluster. Auth and Storage run
-- their own migrations. Passwords are generated per run by run.sh.
create role anon;
create role authenticated;
create role service_role bypassrls;
create role authenticator login noinherit password :'pw';
create role supabase_auth_admin login noinherit createrole password :'pw';
create role supabase_storage_admin login noinherit createrole password :'pw';
grant anon, authenticated, service_role to authenticator, supabase_storage_admin;
create schema auth authorization supabase_auth_admin;
create schema storage authorization supabase_storage_admin;
create schema extensions;
create extension if not exists pgcrypto schema extensions;
alter role supabase_auth_admin set search_path = auth,public,extensions;
alter role supabase_storage_admin set search_path = storage,public,extensions;
grant usage on schema extensions,auth,storage to anon,authenticated,service_role,supabase_storage_admin,supabase_auth_admin;
