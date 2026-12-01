-- Per-user limits for the claude-proxy Edge Function.
--
-- Every allowed request gets one row. It starts with an estimate
-- (reserved_tokens), and the real total (used_tokens) is filled in once Claude
-- has replied. Until then, or if the real total never arrives, the estimate
-- counts towards the user's daily cap.

create table public.ai_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  reserved_tokens integer not null check (reserved_tokens > 0),
  used_tokens integer check (used_tokens >= 0)
);

create index ai_requests_user_id_created_at_idx
  on public.ai_requests (user_id, created_at desc);

-- Access: users can read their own rows, and only the server can change them.
-- Some projects automatically grant access to new tables and functions, and
-- others don't. So this removes any access public, anon and authenticated were
-- given, then grants only what's needed. service_role keeps any it already has.
alter table public.ai_requests enable row level security;

revoke all on table public.ai_requests from public, anon, authenticated;
grant select on table public.ai_requests to authenticated;
grant select, insert, update on table public.ai_requests to service_role;

create policy "Users can read their own AI requests"
  on public.ai_requests
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Checks both limits and reserves tokens as one step.
--
-- If allowed, reservation_id is set. If refused, denied_reason is 'rate_limit'
-- or 'daily_cap', and retry_after_seconds says how long to wait.
create function public.reserve_ai_request(
  p_user_id uuid,
  p_tokens integer,
  p_requests_per_minute integer,
  p_tokens_per_day integer
)
returns table (
  reservation_id uuid,
  denied_reason text,
  retry_after_seconds integer
)
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_now timestamptz;
  v_day_start timestamptz;
  v_slot_taken_at timestamptz;
  v_tokens_today bigint;
begin
  -- In SQL, comparing with null is neither true nor false, so a missing limit
  -- would otherwise behave like no limit at all.
  if p_user_id is null
    or p_tokens is null or p_tokens <= 0
    or p_requests_per_minute is null or p_requests_per_minute <= 0
    or p_tokens_per_day is null or p_tokens_per_day <= 0
  then
    raise exception 'user, tokens and limits are required, and must be positive'
      using errcode = '22023';
  end if;

  -- One check at a time per user. Without this, two simultaneous requests could
  -- both see room for one more. The lock is released when the call finishes.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ai_requests:' || p_user_id::text, 0)
  );

  -- Read the clock after getting the lock: now() is fixed when the transaction
  -- starts, so it would be out of date for a call that had to wait.
  v_now := pg_catalog.clock_timestamp();

  -- If the limit is N, look at the Nth most recent request. If it is still
  -- inside the last minute, every slot is taken until it leaves.
  select r.created_at
    into v_slot_taken_at
    from public.ai_requests r
   where r.user_id = p_user_id
     and r.created_at > v_now - interval '1 minute'
   order by r.created_at desc
  offset p_requests_per_minute - 1
   limit 1;

  if found then
    return query select
      null::uuid,
      'rate_limit'::text,
      greatest(1, ceil(extract(epoch from
        v_slot_taken_at + interval '1 minute' - v_now))::integer);
    return;
  end if;

  v_day_start := date_trunc('day', v_now at time zone 'utc') at time zone 'utc';

  select coalesce(sum(coalesce(r.used_tokens, r.reserved_tokens)), 0)
    into v_tokens_today
    from public.ai_requests r
   where r.user_id = p_user_id
     and r.created_at >= v_day_start;

  if v_tokens_today + p_tokens > p_tokens_per_day then
    return query select
      null::uuid,
      'daily_cap'::text,
      greatest(1, ceil(extract(epoch from
        v_day_start + interval '24 hours' - v_now))::integer);
    return;
  end if;

  return query
    insert into public.ai_requests as r (user_id, created_at, reserved_tokens)
    values (p_user_id, v_now, p_tokens)
    returning r.id, null::text, null::integer;
end;
$$;

-- Replaces an estimate with the real total. Returns false, and changes nothing,
-- if the reservation is already settled or belongs to someone else.
create function public.settle_ai_request(
  p_reservation_id uuid,
  p_user_id uuid,
  p_used_tokens integer
)
returns boolean
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  if p_used_tokens is null or p_used_tokens < 0 then
    raise exception 'used tokens must be zero or more' using errcode = '22023';
  end if;

  update public.ai_requests
     set used_tokens = p_used_tokens
   where id = p_reservation_id
     and user_id = p_user_id
     and used_tokens is null;

  return found;
end;
$$;

-- The limits are function arguments, so only the server may call these.
revoke all on function public.reserve_ai_request(uuid, integer, integer, integer)
  from public, anon, authenticated;
revoke all on function public.settle_ai_request(uuid, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.reserve_ai_request(uuid, integer, integer, integer)
  to service_role;
grant execute on function public.settle_ai_request(uuid, uuid, integer)
  to service_role;
