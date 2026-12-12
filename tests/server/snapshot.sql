-- Only hashes of synthetic data. Auth sessions and transient Storage internals
-- can change on startup and are intentionally not part of this comparison.
select jsonb_build_object(
 'employees',(select jsonb_agg(e order by id) from employees e),
 'tools',(select jsonb_agg(t order by id) from tools t),
 'transfers',(select jsonb_agg(t order by id) from transfers t),
 'history',(select jsonb_agg(h order by id) from tool_history h),
 'service',(select jsonb_agg(s order by id) from tool_service_events s),
 'accounts',(select jsonb_agg(id order by id) from auth.users),
 'bucket',(select jsonb_agg(b order by id) from storage.buckets b)
);
