-- Use the row's organization for administrator reads, including INSERT RETURNING.
-- A stable lookup by ID cannot see a client created by the same statement.
drop policy if exists "scoped read clients" on public.clients;
create policy "scoped read clients" on public.clients for select to authenticated
  using (public.can_administer_organization(organization_id) or public.can_access_client(id));

create or replace function public.configure_project_geo_security(p_project_code text, p_enabled boolean, p_organization_id uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
declare target public.projects%rowtype;
begin
  select p.* into target from public.projects p
  where p.organization_id = p_organization_id and p.project_code = upper(trim(p_project_code))
    and public.can_operate_project(p.id);
  if not found then raise exception 'Project editor access is required'; end if;
  if p_enabled and not exists (select 1 from public.project_markets where project_id = target.id) then
    raise exception 'Add a project market before enabling the country lock';
  end if;

  update public.projects set geo_security_enabled = coalesce(p_enabled, false), updated_at = now()
  where id = target.id;
  insert into public.audit_logs(organization_id, actor_user_id, action, entity_type, entity_id, metadata)
  values (target.organization_id, auth.uid(), 'PROJECT_GEO_SECURITY_UPDATED', 'PROJECT', target.id,
    jsonb_build_object('enabled', coalesce(p_enabled, false)));
  return coalesce(p_enabled, false);
end $$;
revoke all on function public.configure_project_geo_security(text, boolean, uuid) from public, anon;
grant execute on function public.configure_project_geo_security(text, boolean, uuid) to authenticated;

-- Protect the interval between the Worker's project lookup and its first event.
-- The same row lock serializes a complete against other delivery updates.
create or replace function public.guard_project_launch_event()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  is_entry boolean := (new.event_type = 'START' and new.metadata->>'source' in ('redirect', 'test-redirect'))
    or (new.event_type = 'QUALITY_TERMINATE' and new.metadata->>'source' = 'geo-security')
    or (new.event_type = 'QUOTA_FULL' and new.metadata->>'source' like 'quota:%');
  target_status text;
begin
  if is_entry is not true and new.event_type <> 'COMPLETE' then return new; end if;
  select p.status into target_status from public.projects p
    join public.survey_sessions s on s.project_id = p.id
    where s.id = new.session_id
    for no key update of p;
  if is_entry and target_status is distinct from 'LIVE' then
    raise exception using errcode = 'RO409', message = 'Project is not live';
  end if;
  return new;
end $$;

drop trigger if exists survey_events_guard_project_launch on public.survey_events;
create trigger survey_events_guard_project_launch before insert on public.survey_events
for each row execute function public.guard_project_launch_event();

-- Keep this eligibility rule aligned with project_event_metrics.completes.
create or replace function public.billable_project_sessions(p_project_id uuid)
returns setof uuid
language sql stable set search_path = public as $$
  select s.id
  from public.survey_sessions s
  where s.project_id = p_project_id and not s.is_test
    and s.internal_approval_status is distinct from 'REJECTED'
    and s.vendor_approval_status is distinct from 'REJECTED'
    and exists (select 1 from public.survey_events e where e.session_id = s.id and e.event_type = 'COMPLETE')
    and not exists (
      select 1 from public.fraud_flags f where f.session_id = s.id
        and (f.status = 'CONFIRMED'
          or (f.status = 'OPEN' and f.rule_code in ('SPEEDING', 'UNVERIFIED_RETURN', 'NO_CLIENT_REACH')))
    )
$$;

create or replace function public.pause_project_at_quota(p_project_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  target public.projects%rowtype;
  delivered integer;
  in_app boolean;
begin
  select * into target from public.projects
    where id = p_project_id and status = 'LIVE' and quota is not null for no key update;
  if not found then return; end if;
  select count(*) into delivered from public.billable_project_sessions(target.id);
  if delivered < target.quota then return; end if;

  update public.projects set status = 'PAUSED', updated_at = now() where id = target.id;
  insert into public.audit_logs(organization_id, actor_user_id, action, entity_type, entity_id, metadata)
  values (target.organization_id, auth.uid(), 'PROJECT_STATUS_CHANGED', 'PROJECT', target.id,
    jsonb_build_object('project_code', target.project_code, 'from', 'LIVE', 'to', 'PAUSED',
      'reason', 'QUOTA_REACHED', 'quota', target.quota, 'completes', delivered));

  select r.in_app_enabled into in_app from public.notification_rules r
    where r.organization_id = target.organization_id and r.event_type = 'QUOTA_REACHED';
  if coalesce(in_app, true) and not exists (
    select 1 from public.notifications where project_id = target.id
      and event_type = 'QUOTA_REACHED' and created_at >= now() - interval '24 hours'
  ) then
    insert into public.notifications(organization_id, project_id, event_type, severity, title, body, metadata)
    values (target.organization_id, target.id, 'QUOTA_REACHED', 'INFO',
      'Target quota reached for ' || target.project_code,
      target.project_name || ' reached its target of ' || target.quota || ' completes.',
      jsonb_build_object('quota', target.quota, 'completes', delivered));
  end if;
end $$;

-- Run after the existing complete risk checks so held completes cannot pause a project.
create or replace function public.emit_quota_reached_notification()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.event_type = 'COMPLETE' then
    perform public.pause_project_at_quota(s.project_id)
    from public.survey_sessions s where s.id = new.session_id and not s.is_test;
  end if;
  return new;
end $$;

create or replace function public.check_project_quota_change()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.status <> 'LIVE' and new.status = 'LIVE' and new.quota is not null and
    (select count(*) from public.billable_project_sessions(new.id)) >= new.quota then
    raise exception using errcode = 'RO410', message = 'Increase the project quota before resuming fieldwork';
  end if;
  if old.quota is distinct from new.quota then
    perform public.pause_project_at_quota(new.id);
  end if;
  return new;
end $$;

drop trigger if exists projects_check_quota_change on public.projects;
create trigger projects_check_quota_change after update of status, quota on public.projects
for each row execute function public.check_project_quota_change();

create or replace function public.check_project_quota_after_review()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'fraud_flags' then
    perform public.pause_project_at_quota(s.project_id)
    from public.survey_sessions s where s.id = new.session_id and not s.is_test and s.status = 'COMPLETE';
  elsif not new.is_test and new.status = 'COMPLETE' then
    perform public.pause_project_at_quota(new.project_id);
  end if;
  return new;
end $$;

drop trigger if exists fraud_flags_check_project_quota on public.fraud_flags;
create trigger fraud_flags_check_project_quota after update of status on public.fraud_flags
for each row when (old.status is distinct from new.status and new.status = 'DISMISSED')
execute function public.check_project_quota_after_review();

drop trigger if exists survey_sessions_check_project_quota on public.survey_sessions;
create trigger survey_sessions_check_project_quota
after update of internal_approval_status, vendor_approval_status on public.survey_sessions
for each row when (
  (old.internal_approval_status = 'REJECTED' and new.internal_approval_status <> 'REJECTED')
  or (old.vendor_approval_status = 'REJECTED' and new.vendor_approval_status <> 'REJECTED')
)
execute function public.check_project_quota_after_review();

revoke all on function public.guard_project_launch_event(), public.billable_project_sessions(uuid),
  public.pause_project_at_quota(uuid), public.emit_quota_reached_notification(),
  public.check_project_quota_change(), public.check_project_quota_after_review()
from public, anon, authenticated;

-- Reconcile projects that had already met their target before automatic pausing.
select public.pause_project_at_quota(id) from public.projects where status = 'LIVE' and quota is not null;


-- Preserve the original traffic mode when an attempt reference is reused.
create or replace function public.ingest_survey_event(
  p_organization_id uuid, p_project_code text, p_supplier_id uuid,
  p_respondent_ref text, p_event_type text, p_provider_transaction_id text,
  p_occurred_at timestamptz, p_metadata jsonb, p_is_test boolean
)
returns table (session_id uuid, event_id uuid, created boolean)
language plpgsql security definer set search_path=public as $$
declare target_project public.projects%rowtype; target_assignment_id uuid; target_session_id uuid;
  target_event_id uuid; was_created boolean := false;
begin
  if p_event_type not in ('START','REACHED_CLIENT','COMPLETE','TERMINATE','QUOTA_FULL','QUALITY_TERMINATE','ABANDON')
    or coalesce(trim(p_respondent_ref),'')='' then raise exception 'Invalid event'; end if;
  select * into target_project from public.projects p
    where p.organization_id=p_organization_id and p.project_code=p_project_code;
  if not found then raise exception 'Project not found'; end if;
  if p_supplier_id is not null then
    select ps.id into target_assignment_id from public.project_suppliers ps
      where ps.project_id=target_project.id and ps.supplier_id=p_supplier_id;
    if not found then raise exception 'Supplier is not assigned to project'; end if;
    insert into public.survey_sessions(organization_id,project_id,project_supplier_id,respondent_ref,status,is_test)
    values(p_organization_id,target_project.id,target_assignment_id,trim(p_respondent_ref),p_event_type,coalesce(p_is_test,false))
    on conflict(project_id,project_supplier_id,respondent_ref) do update set
      status=excluded.status,
      completed_at=case when p_event_type in ('COMPLETE','TERMINATE','QUOTA_FULL','QUALITY_TERMINATE')
        then coalesce(p_occurred_at,now()) else survey_sessions.completed_at end
    where survey_sessions.is_test = excluded.is_test
    returning id into target_session_id;
  else
    insert into public.survey_sessions(organization_id,project_id,project_supplier_id,respondent_ref,status,is_test)
    values(p_organization_id,target_project.id,null,trim(p_respondent_ref),p_event_type,coalesce(p_is_test,false))
    on conflict(project_id,respondent_ref) where project_supplier_id is null do update set
      status=excluded.status,
      completed_at=case when p_event_type in ('COMPLETE','TERMINATE','QUOTA_FULL','QUALITY_TERMINATE')
        then coalesce(p_occurred_at,now()) else survey_sessions.completed_at end
    where survey_sessions.is_test = excluded.is_test
    returning id into target_session_id;
  end if;
  if target_session_id is null then
    raise exception using errcode = 'RO411', message = 'Live and test attempts require distinct respondent references';
  end if;
  insert into public.survey_events(organization_id,session_id,event_type,provider_transaction_id,occurred_at,metadata)
  values(p_organization_id,target_session_id,p_event_type,nullif(trim(p_provider_transaction_id),''),
    coalesce(p_occurred_at,now()),coalesce(p_metadata,'{}'::jsonb))
  on conflict do nothing returning id into target_event_id;
  was_created := found;
  if not was_created then
    select e.id into target_event_id from public.survey_events e where e.session_id=target_session_id
      and e.event_type=p_event_type
      and coalesce(e.provider_transaction_id,'')=coalesce(nullif(trim(p_provider_transaction_id),''),'');
  end if;
  return query select target_session_id,target_event_id,was_created;
end $$;
revoke all on function public.ingest_survey_event(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean) from public;
grant execute on function public.ingest_survey_event(uuid,text,uuid,text,text,text,timestamptz,jsonb,boolean) to service_role;

create or replace function public.reserve_project_quota(
  p_organization_id uuid,p_project_code text,p_supplier_id uuid,p_respondent_ref text,p_matching_cell_ids jsonb
)
returns table(reservation_id uuid,quota_cell_id uuid,allowed boolean,reason text,reserved_until timestamptz)
language plpgsql security definer set search_path=public as $$
declare target_project public.projects%rowtype; target_assignment public.project_suppliers%rowtype;
  existing public.survey_quota_reservations%rowtype; candidate public.project_quota_cells%rowtype;
  selected_cell_id uuid; used_count integer; candidate_id_text text; match_count integer;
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
    return query select existing.id,existing.quota_cell_id,true,'ALREADY_RESERVED',existing.expires_at; return;
  elsif found and existing.status='CONSUMED' then
    return query select existing.id,existing.quota_cell_id,false,'RESPONDENT_TERMINAL',existing.expires_at; return;
  end if;
  select count(*) into used_count from public.survey_quota_reservations r where r.project_id=target_project.id
    and (r.status='CONSUMED' or (r.status='RESERVED' and r.expires_at>now()));
  if target_project.quota is not null and used_count>=target_project.quota then
    return query select null::uuid,null::uuid,false,'PROJECT_FULL',null::timestamptz; return; end if;
  select count(*) into used_count from public.survey_quota_reservations r
    where r.project_supplier_id=target_assignment.id
    and (r.status='CONSUMED' or (r.status='RESERVED' and r.expires_at>now()));
  if coalesce(target_assignment.target_quota,target_project.quota) is not null
    and used_count>=coalesce(target_assignment.target_quota,target_project.quota) then
    return query select null::uuid,null::uuid,false,'SUPPLIER_FULL',null::timestamptz; return; end if;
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
    (organization_id,project_id,project_supplier_id,quota_cell_id,respondent_ref,status,expires_at)
  values(target_project.organization_id,target_project.id,target_assignment.id,selected_cell_id,
    trim(p_respondent_ref),'RESERVED',now()+interval '2 hours')
  on conflict(project_id,project_supplier_id,respondent_ref) do update set
    quota_cell_id=excluded.quota_cell_id,status='RESERVED',expires_at=excluded.expires_at
  returning id,expires_at into created_id,created_expires;
  reservation_id:=created_id; quota_cell_id:=selected_cell_id; allowed:=true;
  reason:='RESERVED'; reserved_until:=created_expires; return next;
end $$;
revoke all on function public.reserve_project_quota(uuid,text,uuid,text,jsonb) from public;
grant execute on function public.reserve_project_quota(uuid,text,uuid,text,jsonb) to service_role;


-- The router records traffic mode for new hits. Older accepted redirects are
-- classified using their associated sessions.
alter table public.routing_hits add column if not exists is_test boolean;

create or replace function public.project_live_hits_last_24_hours(p_project_id uuid)
returns integer
language sql stable security definer set search_path = public as $$
  select case when public.can_access_project(p_project_id) then (
    select count(*)::integer
    from public.routing_hits h
    where h.project_id = p_project_id and h.hop = 'CLIENT_REDIRECT' and h.decision = 'ROUTED' and h.http_status = 302
      and h.created_at >= statement_timestamp() - interval '24 hours'
      and h.created_at <= statement_timestamp()
      and (h.is_test is false or (h.is_test is null and exists (
        select 1 from public.survey_sessions s
        where s.id = h.session_id and s.project_id = p_project_id and not s.is_test
      )))
  ) else null end
$$;
revoke all on function public.project_live_hits_last_24_hours(uuid) from public, anon;
grant execute on function public.project_live_hits_last_24_hours(uuid) to authenticated, service_role;

create or replace view public.project_event_metrics with (security_invoker=true) as
with session_fraud as (
  select session_id,
    bool_or(status = 'CONFIRMED') as has_confirmed_fraud,
    bool_or(rule_code in ('SPEEDING', 'UNVERIFIED_RETURN', 'NO_CLIENT_REACH') and status in ('OPEN', 'CONFIRMED')) as has_speeding
  from public.fraud_flags
  group by session_id
),
valid_sessions as (
  select s.id,
    s.project_id,
    s.project_supplier_id,
    s.is_test,
    s.started_at,
    s.completed_at,
    s.status,
    (
      coalesce(s.internal_approval_status, 'NOT_REVIEWED') <> 'REJECTED'
      and coalesce(s.vendor_approval_status, 'NOT_REVIEWED') <> 'REJECTED'
      and not coalesce(f.has_confirmed_fraud, false)
      and not coalesce(f.has_speeding, false)
    ) as is_valid_delivery
  from public.survey_sessions s
  left join session_fraud f on f.session_id = s.id
)
select p.organization_id, p.id project_id, p.project_code,
 count(distinct s.id) filter(where not s.is_test and e.event_type='START')::integer starts,
 count(distinct s.id) filter(where not s.is_test and e.event_type='REACHED_CLIENT')::integer reached,
 count(distinct s.id) filter(where not s.is_test and e.event_type='COMPLETE' and s.is_valid_delivery)::integer completes,
 count(distinct s.id) filter(where not s.is_test and e.event_type='TERMINATE')::integer terminates,
 count(distinct s.id) filter(where not s.is_test and e.event_type='QUOTA_FULL')::integer over_quota,
 count(distinct s.id) filter(where not s.is_test and e.event_type='QUALITY_TERMINATE')::integer quality_term,
 count(distinct s.id) filter(where not s.is_test and e.event_type='ABANDON')::integer abandons,
 count(distinct s.id) filter(where not s.is_test and s.status in ('START','REACHED_CLIENT'))::integer in_progress,
 count(distinct s.id) filter(where not s.is_test and e.event_type='COMPLETE' and s.is_valid_delivery and e.occurred_at>=now()-interval '24 hours')::integer completes_l24,
 coalesce(round(100.0*count(distinct s.id) filter(where not s.is_test and e.event_type='COMPLETE' and s.is_valid_delivery)/nullif(count(distinct s.id) filter(where not s.is_test and (e.event_type='TERMINATE' or (e.event_type='COMPLETE' and s.is_valid_delivery))),0),2),0) incidence_rate,
 coalesce(round(100.0*count(distinct s.id) filter(where not s.is_test and e.event_type='COMPLETE' and s.is_valid_delivery)/nullif(count(distinct s.id) filter(where not s.is_test and e.event_type='REACHED_CLIENT'),0),2),0) conversion_rate,
 coalesce(round(100.0*count(distinct s.id) filter(where not s.is_test and e.event_type='ABANDON')/nullif(count(distinct s.id) filter(where not s.is_test and e.event_type='START'),0),2),0) abandon_rate,
 max(e.occurred_at) filter(where not s.is_test) last_event_at,
 max(e.occurred_at) filter(where not s.is_test and e.event_type='COMPLETE' and s.is_valid_delivery) last_complete_at,
 round(avg(extract(epoch from(s.completed_at-s.started_at))) filter(where not s.is_test and s.completed_at is not null and s.is_valid_delivery),0)::integer average_duration_seconds,
 count(distinct s.id) filter(where s.is_test and e.event_type='START')::integer test_starts,
 count(distinct s.id) filter(where s.is_test and e.event_type='COMPLETE')::integer test_completes,
 count(distinct s.id) filter(where s.is_test and e.event_type='TERMINATE')::integer test_terminates,
 count(distinct s.id) filter(where s.is_test and e.event_type='QUOTA_FULL')::integer test_over_quota,
 count(distinct s.id) filter(where s.is_test and e.event_type='QUALITY_TERMINATE')::integer test_quality_term,
 count(distinct s.id) filter(where not s.is_test and e.event_type='COMPLETE')::integer gross_completes,
 count(distinct s.id) filter(where not s.is_test and e.event_type='COMPLETE' and not s.is_valid_delivery)::integer rejected_completes,
 public.project_live_hits_last_24_hours(p.id) live_hits_l24
from public.projects p
left join valid_sessions s on s.project_id=p.id
left join public.survey_events e on e.session_id=s.id
group by p.organization_id,p.id,p.project_code;

-- 2. Updated project_supplier_event_metrics view
create or replace view public.project_supplier_event_metrics with (security_invoker=true) as
with session_fraud as (
  select session_id,
    bool_or(status = 'CONFIRMED') as has_confirmed_fraud,
    bool_or(rule_code in ('SPEEDING', 'UNVERIFIED_RETURN', 'NO_CLIENT_REACH') and status in ('OPEN', 'CONFIRMED')) as has_speeding
  from public.fraud_flags
  group by session_id
),
valid_sessions as (
  select s.id,
    s.project_supplier_id,
    s.is_test,
    (
      coalesce(s.internal_approval_status, 'NOT_REVIEWED') <> 'REJECTED'
      and coalesce(s.vendor_approval_status, 'NOT_REVIEWED') <> 'REJECTED'
      and not coalesce(f.has_confirmed_fraud, false)
      and not coalesce(f.has_speeding, false)
    ) as is_valid_delivery
  from public.survey_sessions s
  left join session_fraud f on f.session_id = s.id
)
select p.organization_id,p.id project_id,p.project_code,ps.id project_supplier_id,ps.supplier_id,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='START')::integer starts,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='REACHED_CLIENT')::integer reached,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='COMPLETE' and ss.is_valid_delivery)::integer completes,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='TERMINATE')::integer terminates,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='QUOTA_FULL')::integer over_quota,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='QUALITY_TERMINATE')::integer quality_term,
 coalesce(round(100.0*count(distinct ss.id) filter(where not ss.is_test and e.event_type='COMPLETE' and ss.is_valid_delivery)/nullif(count(distinct ss.id) filter(where not ss.is_test and (e.event_type='TERMINATE' or (e.event_type='COMPLETE' and ss.is_valid_delivery))),0),2),0) incidence_rate,
 round(count(distinct ss.id) filter(where not ss.is_test and e.event_type='COMPLETE' and ss.is_valid_delivery)*coalesce(ps.supplier_cpi,0),2) cost,
 count(distinct ss.id) filter(where ss.is_test and e.event_type='START')::integer test_starts,
 coalesce(round(100.0*count(distinct ss.id) filter(where not ss.is_test and e.event_type='COMPLETE' and ss.is_valid_delivery)/nullif(count(distinct ss.id) filter(where not ss.is_test and e.event_type='REACHED_CLIENT'),0),2),0) conversion_rate,
 count(distinct ss.id) filter(where ss.is_test and e.event_type='COMPLETE')::integer test_completes,
 count(distinct ss.id) filter(where ss.is_test and e.event_type='TERMINATE')::integer test_terminates,
 count(distinct ss.id) filter(where ss.is_test and e.event_type='QUOTA_FULL')::integer test_over_quota,
 count(distinct ss.id) filter(where ss.is_test and e.event_type='QUALITY_TERMINATE')::integer test_quality_term,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='COMPLETE')::integer gross_completes,
 count(distinct ss.id) filter(where not ss.is_test and e.event_type='COMPLETE' and not ss.is_valid_delivery)::integer rejected_completes
from public.projects p
join public.project_suppliers ps on ps.project_id=p.id
left join valid_sessions ss on ss.project_supplier_id=ps.id
left join public.survey_events e on e.session_id=ss.id
group by p.organization_id,p.id,p.project_code,ps.id,ps.supplier_id,ps.supplier_cpi;


notify pgrst, 'reload schema';
