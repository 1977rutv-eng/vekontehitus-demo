-- Hold the real row lock until two distinct API backends are waiting.
-- A serial or single-connection test fails instead of passing by chance.
begin;
do $$
begin
  perform id from public.tools where name='laser' for update;
  perform pg_advisory_xact_lock(12871);
  for i in 1..300 loop
    perform pg_stat_clear_snapshot();
    if (select count(distinct pid) from pg_stat_activity
        where datname=current_database() and usename='authenticator'
          and state='active' and wait_event_type='Lock') >= 2 then
      return;
    end if;
    perform pg_sleep(0.025);
  end loop;
  raise exception 'Two independent PostgREST sessions did not overlap';
end
$$;
commit;
