-- Allocate a stable reference to each saved market, including legacy projects.
alter table public.project_markets
  add column if not exists market_number integer generated always as identity;
create unique index if not exists project_markets_market_number_key
  on public.project_markets(market_number);

-- Keep the existing RPC available to older Worker builds during rollout.
create or replace function public.read_project_country_markets_v2(p_organization_id uuid, p_project_code text)
returns table(id uuid, country_code text, language_code text, target_quota integer, expected_loi_minutes integer,
  expected_ir numeric, survey_url text, completes integer, reserved integer, remaining integer, market_number integer)
language sql stable security invoker set search_path = public as $$
  select m.id, m.country_code, m.language_code, m.target_quota, m.expected_loi_minutes,
    m.expected_ir, m.survey_url, m.completes, m.reserved, m.remaining, pm.market_number
  from public.read_project_country_markets(p_organization_id, p_project_code) m
  join public.project_markets pm using (id)
  order by m.country_code, m.language_code
$$;

revoke all on function public.read_project_country_markets_v2(uuid, text) from public, anon;
grant execute on function public.read_project_country_markets_v2(uuid, text) to authenticated;

-- A country-specific launch binds to its saved market even if the destination
-- falls back to the project's shared URL. Legacy unbound links keep working
-- for projects with shared survey destinations.
create or replace function public.guard_project_launch_event()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  is_entry boolean := (new.event_type = 'START' and new.metadata->>'source' in ('redirect', 'test-redirect'))
    or (new.event_type = 'QUALITY_TERMINATE' and new.metadata->>'source' = 'geo-security')
    or (new.event_type = 'QUOTA_FULL' and new.metadata->>'source' like 'quota:%');
  target_project_id uuid;
  target_status text;
  session_market_id uuid;
  session_country text;
  market public.project_markets%rowtype;
begin
  if is_entry is not true and new.event_type <> 'COMPLETE' then return new; end if;
  select p.id, p.status, s.market_id, s.country_code into target_project_id, target_status, session_market_id, session_country
    from public.projects p join public.survey_sessions s on s.project_id = p.id
    where s.id = new.session_id for no key update of p;
  if is_entry and target_status is distinct from 'LIVE' then
    raise exception using errcode = 'RO409', message = 'Project is not live';
  end if;
  if is_entry and new.metadata ? 'marketId' then
    select * into market from public.project_markets m
      where m.project_id = target_project_id and m.id::text = new.metadata->>'marketId';
    if not found or (session_market_id is not null and session_market_id <> market.id)
      or (session_market_id is null and session_country is not null and session_country <> market.country_code) then
      raise exception using errcode = 'RO412', message = 'The respondent attempt does not match this country link';
    end if;
    if session_market_id is null then
      update public.survey_sessions set market_id = market.id, country_code = market.country_code
        where id = new.session_id;
    end if;
  elsif is_entry and exists (
    select 1 from public.project_markets m where m.project_id = target_project_id and m.survey_url is not null
  ) then
    raise exception using errcode = 'RO412', message = 'Use a country-specific survey link';
  end if;
  return new;
end $$;

create or replace function public.reserve_project_quota(
  p_organization_id uuid,p_project_code text,p_supplier_id uuid,p_respondent_ref text,p_matching_cell_ids jsonb,p_market_id uuid
)
returns table(reservation_id uuid,quota_cell_id uuid,allowed boolean,reason text,reserved_until timestamptz)
language plpgsql security definer set search_path=public as $$
declare target_project public.projects%rowtype; target_assignment public.project_suppliers%rowtype;
  market public.project_markets%rowtype;
  existing public.survey_quota_reservations%rowtype; candidate public.project_quota_cells%rowtype;
  selected_cell_id uuid; used_count integer; candidate_id_text text; match_count integer;
  project_completes integer; market_completes integer; supplier_completes integer;
  created_id uuid; created_expires timestamptz;
begin
  if coalesce(trim(p_respondent_ref),'')='' or jsonb_typeof(coalesce(p_matching_cell_ids,'[]'::jsonb))<>'array'
    then raise exception 'Invalid quota reservation'; end if;
  select * into target_project from public.projects
    where organization_id=p_organization_id and project_code=upper(trim(p_project_code)) for no key update;
  if not found then raise exception 'Project not found'; end if;
  if target_project.status <> 'LIVE' then
    return query select null::uuid,null::uuid,false,'PROJECT_NOT_LIVE',null::timestamptz; return;
  end if;
  select * into target_assignment from public.project_suppliers
    where project_id=target_project.id and supplier_id=p_supplier_id for no key update;
  if not found then raise exception 'Supplier is not assigned to project'; end if;
  if p_market_id is not null then
    select * into market from public.project_markets m
      where m.id = p_market_id and m.project_id = target_project.id;
    if not found then return query select null::uuid,null::uuid,false,'MARKET_MISMATCH',null::timestamptz; return; end if;
  elsif exists (select 1 from public.project_markets m where m.project_id = target_project.id and m.survey_url is not null) then
    return query select null::uuid,null::uuid,false,'MARKET_MISMATCH',null::timestamptz; return;
  end if;
  if exists (
    select 1 from public.survey_sessions s where s.project_id = target_project.id
      and s.project_supplier_id = target_assignment.id and s.respondent_ref = trim(p_respondent_ref)
      and ((s.market_id is not null and s.market_id is distinct from p_market_id)
        or (p_market_id is not null and s.market_id is null and s.country_code is not null and s.country_code <> market.country_code))
  ) then return query select null::uuid,null::uuid,false,'MARKET_MISMATCH',null::timestamptz; return; end if;
  if exists(select 1 from public.survey_sessions s where s.project_id=target_project.id
    and s.project_supplier_id=target_assignment.id and s.respondent_ref=trim(p_respondent_ref)
    and s.is_test) then
    return query select null::uuid,null::uuid,false,'RESPONDENT_MODE_MISMATCH',null::timestamptz; return;
  end if;
  if exists(select 1 from public.survey_sessions s where s.project_id=target_project.id
    and s.project_supplier_id=target_assignment.id and s.respondent_ref=trim(p_respondent_ref)
    and s.status in ('COMPLETE','TERMINATE','QUOTA_FULL','QUALITY_TERMINATE','ABANDON')) then
    return query select null::uuid,null::uuid,false,'RESPONDENT_TERMINAL',null::timestamptz; return;
  end if;
  update public.survey_quota_reservations r set status='EXPIRED'
    where r.project_id=target_project.id and r.status='RESERVED' and r.expires_at<=now();
  select * into existing from public.survey_quota_reservations r where r.project_id=target_project.id
    and r.project_supplier_id=target_assignment.id and r.respondent_ref=trim(p_respondent_ref) for update;
  if found and existing.status='RESERVED' and existing.expires_at>now() then
    if existing.market_id is null and p_market_id is not null and exists (
      select 1 from public.survey_sessions s where s.project_id = target_project.id
        and s.project_supplier_id = target_assignment.id and s.respondent_ref = existing.respondent_ref
        and s.country_code = market.country_code and s.language_code = market.language_code and not s.is_test
    ) then
      update public.survey_quota_reservations r set market_id = p_market_id where r.id = existing.id;
    elsif existing.market_id is distinct from p_market_id then
      return query select null::uuid,null::uuid,false,'MARKET_MISMATCH',null::timestamptz; return;
    end if;
    return query select existing.id,existing.quota_cell_id,true,'ALREADY_RESERVED',existing.expires_at; return;
  elsif found and existing.status='CONSUMED' then
    return query select existing.id,existing.quota_cell_id,false,'RESPONDENT_TERMINAL',existing.expires_at; return;
  end if;
  -- Capacity is accepted completes plus active reservations. Held and
  -- rejected completes cannot leave the displayed count below a permanent cap.
  select count(*),
    count(*) filter (where s.market_id = p_market_id or
      (s.market_id is null and s.country_code = market.country_code and s.language_code = market.language_code)),
    count(*) filter (where s.project_supplier_id = target_assignment.id)
  into project_completes, market_completes, supplier_completes
  from public.billable_project_sessions(target_project.id) b(session_id)
  join public.survey_sessions s on s.id = b.session_id;

  select project_completes + count(*) into used_count
  from public.survey_quota_reservations r where r.project_id = target_project.id
    and r.status = 'RESERVED' and r.expires_at > now();
  if target_project.quota is not null and used_count >= target_project.quota then
    return query select null::uuid,null::uuid,false,'PROJECT_FULL',null::timestamptz; return;
  end if;
  if p_market_id is not null then
    used_count := market_completes + public.active_country_reservations(
      target_project.id, market.id, market.country_code, market.language_code
    );
    if used_count >= market.target_quota then
      return query select null::uuid,null::uuid,false,'MARKET_FULL',null::timestamptz; return;
    end if;
  end if;
  select supplier_completes + count(*) into used_count from public.survey_quota_reservations r
    where r.project_supplier_id = target_assignment.id and r.status = 'RESERVED' and r.expires_at > now();
  if coalesce(target_assignment.target_quota,target_project.quota) is not null
    and used_count>=coalesce(target_assignment.target_quota,target_project.quota) then
    return query select null::uuid,null::uuid,false,'SUPPLIER_FULL',null::timestamptz; return;
  end if;
  match_count := jsonb_array_length(coalesce(p_matching_cell_ids,'[]'::jsonb));
  for candidate_id_text in select value from jsonb_array_elements_text(coalesce(p_matching_cell_ids,'[]'::jsonb)) loop
    if candidate_id_text !~* '^[0-9a-f-]{36}$' then continue; end if;
    select * into candidate from public.project_quota_cells c
      where c.id=candidate_id_text::uuid and c.project_id=target_project.id and c.active for update;
    if not found then continue; end if;
    select count(*) into used_count from public.survey_quota_reservations r where r.quota_cell_id=candidate.id
      and (r.status='CONSUMED' or (r.status='RESERVED' and r.expires_at>now()));
    if used_count<candidate.target_quota then selected_cell_id:=candidate.id; exit; end if;
  end loop;
  if match_count>0 and selected_cell_id is null then
    return query select null::uuid,null::uuid,false,'QUOTA_CELL_FULL',null::timestamptz; return; end if;
  insert into public.survey_quota_reservations
    (organization_id,project_id,project_supplier_id,quota_cell_id,market_id,respondent_ref,status,expires_at)
  values(target_project.organization_id,target_project.id,target_assignment.id,selected_cell_id,p_market_id,
    trim(p_respondent_ref),'RESERVED',now()+interval '2 hours')
  on conflict(project_id,project_supplier_id,respondent_ref) do update set
    quota_cell_id=excluded.quota_cell_id,market_id=excluded.market_id,status='RESERVED',expires_at=excluded.expires_at
  returning id,expires_at into created_id,created_expires;
  reservation_id:=created_id; quota_cell_id:=selected_cell_id; allowed:=true;
  reason:='RESERVED'; reserved_until:=created_expires; return next;
end $$;
revoke all on function public.reserve_project_quota(uuid,text,uuid,text,jsonb,uuid) from public;
grant execute on function public.reserve_project_quota(uuid,text,uuid,text,jsonb,uuid) to service_role;

-- Reuse the existing event writer while returning the actual outcome to new
-- callers. Keep the original RPC contract available during rollout.
do $$ begin
  if to_regprocedure('public.persist_survey_event(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean)') is null then
    alter function public.ingest_survey_event(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean)
      rename to persist_survey_event;
  end if;
end $$;
revoke all on function public.persist_survey_event(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean)
  from public, anon, authenticated, service_role;

create or replace function public.ingest_survey_event_v2(
  p_organization_id uuid, p_project_code text, p_supplier_id uuid,
  p_respondent_ref text, p_event_type text, p_provider_transaction_id text,
  p_occurred_at timestamptz, p_metadata jsonb, p_is_test boolean
)
returns table(session_id uuid, event_id uuid, created boolean, event_type text)
language plpgsql security definer set search_path = public as $$
declare
  target_project_id uuid;
  target_session public.survey_sessions%rowtype;
  reservation public.survey_quota_reservations%rowtype;
  accepted boolean;
  saved_type text := p_event_type;
  saved_metadata jsonb := coalesce(p_metadata, '{}'::jsonb);
begin
  -- Take the project lock before the session lock, in the same order as
  -- quota admission. Entry and completion triggers also take this lock.
  if p_event_type = 'COMPLETE'
    or (p_event_type = 'START' and p_metadata->>'source' in ('redirect', 'test-redirect'))
    or (p_event_type = 'QUALITY_TERMINATE' and p_metadata->>'source' = 'geo-security')
    or (p_event_type = 'QUOTA_FULL' and p_metadata->>'source' like 'quota:%') then
    select p.id into target_project_id from public.projects p
      where p.organization_id = p_organization_id and p.project_code = p_project_code
      for no key update;
  end if;
  if p_event_type = 'COMPLETE' and p_is_test is not true and p_supplier_id is not null then
    select s.* into target_session from public.survey_sessions s
      join public.project_suppliers ps on ps.id = s.project_supplier_id
      where s.project_id = target_project_id and ps.supplier_id = p_supplier_id
        and s.respondent_ref = trim(p_respondent_ref) and not s.is_test
      for no key update of s;

    if target_session.status = 'QUOTA_FULL' and exists (
      select 1 from public.survey_events e where e.session_id = target_session.id
        and e.event_type = 'QUOTA_FULL' and e.metadata->>'reasonCode' = 'LATE_RESERVATION_QUOTA_FULL'
        and coalesce(e.provider_transaction_id, '') = coalesce(nullif(trim(p_provider_transaction_id), ''), '')
    ) then
      saved_type := 'QUOTA_FULL';
    elsif target_session.status in ('START', 'REACHED_CLIENT') and target_session.market_id is not null then
      select r.* into reservation from public.survey_quota_reservations r
        where r.project_id = target_project_id and r.project_supplier_id = target_session.project_supplier_id
          and r.respondent_ref = target_session.respondent_ref;
      if reservation.status = 'EXPIRED' or (reservation.status = 'RESERVED' and reservation.expires_at <= now()) then
        select q.allowed into accepted from public.reserve_project_quota(
          p_organization_id, p_project_code, p_supplier_id, p_respondent_ref,
          case when reservation.quota_cell_id is null then '[]'::jsonb else jsonb_build_array(reservation.quota_cell_id) end,
          target_session.market_id
        ) q;
        if accepted is not true then
          saved_type := 'QUOTA_FULL';
          saved_metadata := saved_metadata || jsonb_build_object('reasonCode', 'LATE_RESERVATION_QUOTA_FULL');
        end if;
      end if;
    end if;
  end if;

  return query select result.session_id, result.event_id, result.created, saved_type
    from public.persist_survey_event(p_organization_id, p_project_code, p_supplier_id, p_respondent_ref,
      saved_type, p_provider_transaction_id, p_occurred_at, saved_metadata, p_is_test) result;
end $$;
revoke all on function public.ingest_survey_event_v2(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.ingest_survey_event_v2(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean) to service_role;

create or replace function public.ingest_survey_event(
  p_organization_id uuid, p_project_code text, p_supplier_id uuid,
  p_respondent_ref text, p_event_type text, p_provider_transaction_id text,
  p_occurred_at timestamptz, p_metadata jsonb, p_is_test boolean
)
returns table(session_id uuid, event_id uuid, created boolean)
language sql security definer set search_path = public as $$
  select result.session_id, result.event_id, result.created
  from public.ingest_survey_event_v2(p_organization_id, p_project_code, p_supplier_id, p_respondent_ref,
    p_event_type, p_provider_transaction_id, p_occurred_at, p_metadata, p_is_test) result
$$;
revoke all on function public.ingest_survey_event(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.ingest_survey_event(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean) to service_role;

notify pgrst, 'reload schema';
