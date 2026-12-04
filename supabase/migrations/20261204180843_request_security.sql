-- Server-only, atomic counters. No raw email or IP addresses are stored.
create table public.request_rate_limits (
  bucket_key text primary key,
  attempts integer not null check (attempts > 0),
  window_started_at timestamptz not null default now()
);
alter table public.request_rate_limits enable row level security;
revoke all on public.request_rate_limits from public, anon, authenticated;
grant select, insert, update, delete on public.request_rate_limits to service_role;
create index request_rate_limits_expiry on public.request_rate_limits(window_started_at);

create function public.consume_request_rate_limit(p_kind text, p_ip_hash text, p_identity_hash text default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_keys text[];
  v_limits integer[];
  v_start timestamptz;
  v_count integer;
  v_now timestamptz := clock_timestamp();
  i integer;
begin
  if p_kind not in ('login','contact') or p_kind is null
     or p_ip_hash is null or p_ip_hash !~ '^[a-f0-9]{64}$'
     or (p_kind='login' and (p_identity_hash is null or p_identity_hash !~ '^[a-f0-9]{64}$')) then
    raise exception 'Invalid rate limit request';
  end if;
  -- Indexed expiry keeps stale hashes for at most a day of ongoing traffic.
  delete from public.request_rate_limits where window_started_at < v_now - interval '1 day';
  if p_kind='login' then
    v_keys := array['login:ip:'||p_ip_hash, 'login:identity:'||p_identity_hash];
    v_limits := array[30,5];
  else
    v_keys := array['contact:ip:'||p_ip_hash];
    v_limits := array[3];
  end if;
  for i in 1..array_length(v_keys,1) loop
    insert into public.request_rate_limits as counter(bucket_key,attempts,window_started_at)
    values(v_keys[i],1,v_now)
    on conflict (bucket_key) do update set
      attempts = case when counter.window_started_at <= v_now - interval '15 minutes' then 1 else counter.attempts+1 end,
      window_started_at = case when counter.window_started_at <= v_now - interval '15 minutes' then v_now else counter.window_started_at end
    where counter.window_started_at <= v_now - interval '15 minutes' or counter.attempts < v_limits[i]
    returning attempts,window_started_at into v_count,v_start;
    if not found then
      select window_started_at into v_start from public.request_rate_limits where bucket_key=v_keys[i];
      return jsonb_build_object('allowed',false,'retry_after_seconds',greatest(1,ceil(extract(epoch from (v_start+interval '15 minutes'-v_now)))));
    end if;
  end loop;
  return jsonb_build_object('allowed',true,'retry_after_seconds',0);
end;
$$;
revoke all on function public.consume_request_rate_limit(text,text,text) from public, anon, authenticated;
grant execute on function public.consume_request_rate_limit(text,text,text) to service_role;
