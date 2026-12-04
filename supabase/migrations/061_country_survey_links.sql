alter table public.project_markets add column if not exists survey_url text
  check (survey_url is null or (length(survey_url) <= 2048 and survey_url ~ '^https?://[^[:space:]]+$'));
alter table public.survey_quota_reservations add column if not exists market_id uuid
  references public.project_markets(id) on delete set null;
alter table public.survey_sessions add column if not exists market_id uuid
  references public.project_markets(id) on delete set null;
create index if not exists survey_quota_reservations_market_idx
  on public.survey_quota_reservations(market_id) where market_id is not null;
create index if not exists survey_sessions_market_idx
  on public.survey_sessions(market_id) where market_id is not null;

create or replace function public.save_project_country_markets(p_project_id uuid, p_markets jsonb)
returns void language plpgsql security invoker set search_path = public as $$
declare
  target public.projects%rowtype;
  target_count bigint;
  linked_count integer;
begin
  select * into target from public.projects where id = p_project_id
    and public.can_operate_project(id) for no key update;
  if not found then raise exception using errcode = '42501', message = 'Project editor access is required'; end if;
  if coalesce(jsonb_typeof(p_markets), '') <> 'array' or jsonb_array_length(p_markets) not between 1 and 50 then
    raise exception using errcode = 'RO422', message = 'Add at least one country market';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_markets) m("countryCode" text, "languageCode" text, "targetQuota" integer, "expectedLoiMinutes" integer, "expectedIr" numeric, "surveyUrl" text)
    where coalesce(m."countryCode", '') !~ '^[A-Z]{2}$' or coalesce(m."languageCode", '') !~ '^[a-z]{2,8}(-[a-z0-9]{2,8})*$'
      or coalesce(m."targetQuota", 0) < 1 or coalesce(m."expectedLoiMinutes", 0) < 1
      or m."expectedIr" is null or m."expectedIr" not between 0 and 100
      or (nullif(m."surveyUrl", '') is not null and (length(m."surveyUrl") > 2048 or m."surveyUrl" !~ '^https?://[^[:space:]]+$'))
  ) then raise exception using errcode = 'RO422', message = 'Enter valid country targets, survey URLs, LOI and IR'; end if;

  select sum((m->>'targetQuota')::integer), count(nullif(m->>'surveyUrl', ''))
  into target_count, linked_count from jsonb_array_elements(p_markets) m;
  if target_count > 2147483647 then raise exception using errcode = 'RO422', message = 'The total complete quota is too large'; end if;
  if exists (select 1 from jsonb_array_elements(p_markets) m group by m->>'countryCode' having count(*) > 1) then
    raise exception using errcode = 'RO422', message = 'Use one market row per country';
  end if;
  if linked_count > 0 and (
    linked_count <> jsonb_array_length(p_markets)
    or linked_count <> (select count(distinct m->>'surveyUrl') from jsonb_array_elements(p_markets) m)
  ) then raise exception using errcode = 'RO422', message = 'Enter a distinct survey destination for every country'; end if;
  if linked_count = 0 and exists (select 1 from public.project_markets where project_id = target.id and survey_url is not null) then
    raise exception using errcode = 'RO422', message = 'Every configured country requires its survey destination';
  end if;

  -- Keep existing IDs when quotas or URLs change. A live attempt retains its country.
  if exists (
    select 1 from public.project_markets pm
    join public.survey_quota_reservations r on r.market_id = pm.id
    where pm.project_id = target.id and r.status = 'RESERVED' and r.expires_at > now()
      and not exists (select 1 from jsonb_array_elements(p_markets) m where m->>'countryCode' = pm.country_code and m->>'languageCode' = pm.language_code)
  ) then raise exception using errcode = 'RO422', message = 'Wait for active country reservations before removing a market or changing its language'; end if;
  delete from public.project_markets pm where pm.project_id = target.id
    and not exists (select 1 from jsonb_array_elements(p_markets) m where m->>'countryCode' = pm.country_code and m->>'languageCode' = pm.language_code);
  insert into public.project_markets(project_id, country_code, language_code, target_quota, expected_loi_minutes, expected_ir, survey_url)
  select target.id, m."countryCode", m."languageCode", m."targetQuota", m."expectedLoiMinutes", m."expectedIr", nullif(m."surveyUrl", '')
  from jsonb_to_recordset(p_markets) m("countryCode" text, "languageCode" text, "targetQuota" integer, "expectedLoiMinutes" integer, "expectedIr" numeric, "surveyUrl" text)
  on conflict (project_id, country_code, language_code) do update set
    target_quota = excluded.target_quota, expected_loi_minutes = excluded.expected_loi_minutes,
    expected_ir = excluded.expected_ir, survey_url = excluded.survey_url;

  update public.projects set quota = target_count, updated_at = now(),
    survey_multi_link = case when linked_count > 0 then linked_count > 1 else survey_multi_link end
  where id = target.id;
  insert into public.audit_logs(organization_id, actor_user_id, action, entity_type, entity_id, metadata)
  values(target.organization_id, auth.uid(), 'PROJECT_MARKETS_REPLACED', 'PROJECT', target.id,
    jsonb_build_object('project_code', target.project_code, 'target_completes', target_count,
      'markets', (select jsonb_agg(m - 'surveyUrl') from jsonb_array_elements(p_markets) m)));
end $$;

create or replace function public.active_country_reservations(
  p_project_id uuid, p_market_id uuid, p_country_code text, p_language_code text
)
returns integer language sql stable set search_path = public as $$
  select count(*)::integer from public.survey_quota_reservations r
  where r.project_id = p_project_id and r.status = 'RESERVED' and r.expires_at > now()
    and (r.market_id = p_market_id or (r.market_id is null and exists (
      select 1 from public.survey_sessions s where s.project_id = r.project_id
        and s.project_supplier_id = r.project_supplier_id and s.respondent_ref = r.respondent_ref
        and not s.is_test and s.country_code = p_country_code and s.language_code = p_language_code
    )))
$$;

create or replace function public.read_project_country_markets(p_organization_id uuid, p_project_code text)
returns table(id uuid, country_code text, language_code text, target_quota integer, expected_loi_minutes integer,
  expected_ir numeric, survey_url text, completes integer, reserved integer, remaining integer)
language sql stable security definer set search_path = public as $$
  with target as (
    select p.id from public.projects p where p.organization_id = p_organization_id
      and p.project_code = upper(trim(p_project_code)) and public.can_access_project(p.id)
  ), valid as materialized (
    select s.market_id, s.country_code, s.language_code from target t
    cross join lateral public.billable_project_sessions(t.id) b(session_id)
    join public.survey_sessions s on s.id = b.session_id
  )
  select m.id, m.country_code, m.language_code, m.target_quota, m.expected_loi_minutes,
    m.expected_ir, m.survey_url, delivery.completes, hold.reserved,
    greatest(0, m.target_quota - delivery.completes - hold.reserved)
  from target t join public.project_markets m on m.project_id = t.id
  cross join lateral (
    select count(*)::integer completes from valid v where v.market_id = m.id
      or (v.market_id is null and v.country_code = m.country_code and v.language_code = m.language_code)
  ) delivery
  cross join lateral (
    select public.active_country_reservations(t.id, m.id, m.country_code, m.language_code) reserved
  ) hold
  order by m.country_code, m.language_code
$$;

-- Replace migration 050's broken call with the actual v4 signature. The
-- complete project and every market are saved in one transaction.
create or replace function public.create_project_atomic(
  p_project_name text, p_client_name text, p_client_po text, p_type text, p_category text,
  p_client_cpi numeric, p_currency text, p_survey_url text, p_test_survey_url text, p_survey_parameters jsonb,
  p_supplier_assignments jsonb, p_markets jsonb, p_geo_security_enabled boolean default false,
  p_reference_setup jsonb default '{}'::jsonb
)
returns table(project_id uuid, project_code text, status text)
language plpgsql security invoker set search_path = public as $$
declare
  created record;
  market jsonb;
  target_count integer;
  markets jsonb;
begin
  if coalesce(jsonb_typeof(p_markets), '') <> 'array' or jsonb_array_length(p_markets) not between 1 and 50 then
    raise exception using errcode = 'RO422', message = 'Add at least one country market';
  end if;
  select jsonb_agg(jsonb_build_object(
    'countryCode', coalesce(m->>'countryCode', m->>'country_code'),
    'languageCode', coalesce(m->>'languageCode', m->>'language_code'),
    'targetQuota', coalesce(m->>'targetQuota', m->>'target_quota'),
    'expectedLoiMinutes', coalesce(m->>'expectedLoiMinutes', m->>'expected_loi_minutes', '10'),
    'expectedIr', coalesce(m->>'expectedIr', m->>'expected_ir', '50'),
    'surveyUrl', coalesce(m->>'surveyUrl', m->>'survey_url')
  ) order by position)
  into markets from jsonb_array_elements(p_markets) with ordinality as elements(m, position);
  market := markets->0;
  select sum((m->>'targetQuota')::integer) into target_count from jsonb_array_elements(markets) m;
  select cp.* into created from public.create_project_with_market_v4(
    p_project_name, p_client_name, p_client_po, p_type, p_category, p_client_cpi, target_count,
    market->>'countryCode', market->>'languageCode', (market->>'expectedLoiMinutes')::integer,
    (market->>'expectedIr')::numeric, p_supplier_assignments, p_survey_url, p_test_survey_url, p_survey_parameters
  ) cp;
  update public.projects p set
    cpi_currency = coalesce(nullif(trim(p_currency), ''), 'USD'),
    geo_security_enabled = coalesce(p_geo_security_enabled, false),
    segment = p_reference_setup->>'segment',
    survey_multi_link = coalesce((p_reference_setup->>'survey_multi_link')::boolean, false),
    campaign_banner = coalesce(p_reference_setup->>'campaign_banner', 'HIDE'),
    security_controls = coalesce(p_reference_setup->'security_controls', '{}'::jsonb),
    prescreening_questions = coalesce(p_reference_setup->'prescreening_questions', '[]'::jsonb),
    end_date = nullif(p_reference_setup->>'end_date', '')::date
  where p.id = created.project_id;
  perform public.save_project_country_markets(created.project_id, markets);
  return query select created.project_id, created.project_code, created.status;
end $$;

create or replace function public.update_project_core_v4(
  p_project_code text, p_project_name text, p_client_po text, p_project_type text, p_category text,
  p_client_cpi numeric, p_quota integer, p_end_date date
)
returns table(project_id uuid, project_code text, status text)
language plpgsql security invoker set search_path = public as $$
declare target public.projects%rowtype; market_count integer;
begin
  if coalesce(trim(p_project_name), '') = '' or coalesce(p_client_cpi,-1) < 0 or coalesce(p_quota,0) < 1 then
    raise exception using errcode = 'RO422', message = 'Enter a valid project name, CPI, and whole-number complete quota';
  end if;
  select * into target from public.projects p where p.project_code = upper(trim(p_project_code))
    and public.can_operate_project(p.id) for no key update;
  if not found then raise exception using errcode = '42501', message = 'Project editor access is required'; end if;

  select count(*) into market_count from public.project_markets pm where pm.project_id = target.id;
  if market_count > 1 and p_quota is distinct from target.quota then
    raise exception using errcode = 'RO422', message = 'Edit the country targets in Markets to change the total complete quota';
  end if;
  if market_count = 1 then
    update public.project_markets pm set target_quota = p_quota where pm.project_id = target.id and pm.target_quota <> p_quota;
  end if;
  update public.projects p set project_name = trim(p_project_name), client_po = nullif(trim(p_client_po),''),
    project_type = nullif(trim(p_project_type),''), category = nullif(trim(p_category),''),
    client_cpi = p_client_cpi, quota = p_quota, end_date = p_end_date, updated_at = now()
  where p.id = target.id;
  insert into public.audit_logs(organization_id, actor_user_id, action, entity_type, entity_id, metadata)
  values(target.organization_id, auth.uid(), 'PROJECT_UPDATED', 'PROJECT', target.id,
    jsonb_build_object('before', to_jsonb(target), 'project_code', target.project_code, 'target_completes', p_quota));
  return query select p.id, p.project_code, p.status from public.projects p where p.id = target.id;
end $$;

revoke all on function public.save_project_country_markets(uuid, jsonb),
  public.read_project_country_markets(uuid, text) from public, anon;
revoke all on function public.active_country_reservations(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.save_project_country_markets(uuid, jsonb),
  public.read_project_country_markets(uuid, text) to authenticated;

-- Bind the attempt to its launch market inside the same transaction as the
-- first event. Provider outcomes continue to resolve by the original RID.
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
      where m.project_id = target_project_id and m.id::text = new.metadata->>'marketId' and m.survey_url is not null;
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
      where m.id = p_market_id and m.project_id = target_project.id and m.survey_url is not null;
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

-- Keep old Worker builds and RPC callers compatible for legacy projects.
create or replace function public.reserve_project_quota(
  p_organization_id uuid,p_project_code text,p_supplier_id uuid,p_respondent_ref text,p_matching_cell_ids jsonb
)
returns table(reservation_id uuid,quota_cell_id uuid,allowed boolean,reason text,reserved_until timestamptz)
language sql security definer set search_path = public as $$
  select * from public.reserve_project_quota(p_organization_id,p_project_code,p_supplier_id,p_respondent_ref,p_matching_cell_ids,null::uuid)
$$;

notify pgrst, 'reload schema';
