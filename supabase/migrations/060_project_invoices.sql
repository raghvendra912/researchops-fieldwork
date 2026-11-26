create table if not exists public.project_invoices (
  project_id uuid primary key references public.projects(id) on delete restrict,
  organization_id uuid not null references public.organizations(id) on delete restrict,
  invoice_number text not null,
  issued_at timestamptz not null default now(),
  snapshot jsonb not null,
  unique (organization_id, invoice_number)
);

alter table public.project_invoices enable row level security;
revoke all on public.project_invoices from public, anon, authenticated;
grant select on public.project_invoices to authenticated;
drop policy if exists "administrators read project invoices" on public.project_invoices;
create policy "administrators read project invoices" on public.project_invoices
  for select to authenticated using (public.can_administer_organization(organization_id));

create or replace function public.list_invoice_projects(p_organization_id uuid, p_search text default '')
returns table(project_code text, project_name text, client_name text, status text, invoice jsonb)
language sql stable security invoker set search_path = public as $$
  select p.project_code, p.project_name, coalesce(i.snapshot->>'clientName', c.name), p.status, i.snapshot
  from public.projects p
  left join public.clients c on c.id = p.client_id and c.organization_id = p.organization_id
  left join public.project_invoices i on i.project_id = p.id
  where p.organization_id = p_organization_id
    and public.can_administer_organization(p_organization_id)
    and ((c.id is not null and p.status in ('ID_SUBMITTED', 'INVOICED')) or i.project_id is not null)
    and (
      coalesce(trim(p_search), '') = ''
      or strpos(lower(concat_ws(' ', p.project_code, p.project_name, coalesce(i.snapshot->>'clientName', c.name))), lower(trim(p_search))) > 0
    )
  order by p.updated_at desc, p.project_code
  limit 50
$$;

create or replace function public.issue_project_invoice(p_organization_id uuid, p_project_code text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  target public.projects%rowtype;
  customer public.clients%rowtype;
  workspace_name text;
  metrics record;
  billable_count integer;
  invoice_lines jsonb;
  total numeric;
  invoice jsonb;
  invoice_no text;
  invoice_issued_at timestamptz := clock_timestamp();
begin
  if not public.can_administer_organization(p_organization_id) then
    raise exception using errcode = '42501', message = 'Workspace administrator access is required';
  end if;
  select p.* into target from public.projects p
    where p.organization_id = p_organization_id and p.project_code = upper(trim(p_project_code))
    for no key update;
  if not found then
    raise exception using errcode = 'RO404', message = 'Project not found';
  end if;
  select i.snapshot into invoice from public.project_invoices i where i.project_id = target.id;
  if found then return invoice; end if;

  if target.status not in ('ID_SUBMITTED', 'INVOICED') then
    raise exception using errcode = 'RO422', message = 'Submit the project respondent IDs before creating an invoice';
  end if;
  select * into customer from public.clients where id = target.client_id and organization_id = target.organization_id;
  if not found then raise exception using errcode = 'RO422', message = 'Assign a client before creating an invoice'; end if;
  select name into workspace_name from public.organizations where id = target.organization_id;
  select starts, reached, gross_completes, completes into metrics
    from public.project_event_metrics where project_id = target.id;

  if target.marketplace_survey_id is not null then
    -- Marketplace invoices use the confirmed rate on each billable delivery.
    if exists (
      select 1 from public.finance_ledger_entries e
      where e.project_id = target.id and e.kind = 'REVENUE' and e.status = 'PENDING'
    ) then raise exception using errcode = 'RO422', message = 'Wait for marketplace revenue to settle before creating an invoice'; end if;

    if exists (
      select 1 from public.finance_ledger_entries e
      where e.project_id = target.id and e.kind = 'REVENUE'
        and e.entry_type = 'COMPLETE' and e.status = 'CONFIRMED' and e.currency <> target.cpi_currency
    ) then raise exception using errcode = 'RO422', message = 'The project has confirmed revenue in more than one currency'; end if;

    select coalesce(sum(r.quantity), 0), coalesce(sum(r.quantity * r.rate), 0),
      jsonb_agg(jsonb_build_object('quantity', r.quantity, 'rate', r.rate, 'amount', r.quantity * r.rate) order by r.rate)
    into billable_count, total, invoice_lines
    from (
      select e.amount as rate, count(*)::integer as quantity
      from public.finance_ledger_entries e
      join public.billable_project_sessions(target.id) as billable(session_id) on billable.session_id = e.session_id
      where e.project_id = target.id and e.kind = 'REVENUE' and e.entry_type = 'COMPLETE' and e.status = 'CONFIRMED'
        and not exists (
          select 1 from public.finance_ledger_entries reversed
          where reversed.session_id = e.session_id and reversed.kind = 'REVENUE' and reversed.entry_type = 'REVERSAL'
        )
      group by e.amount
    ) r;
  else
    if target.client_cpi is null then
      raise exception using errcode = 'RO422', message = 'Set the project client CPI before creating an invoice';
    end if;
    select count(*) into billable_count
    from public.billable_project_sessions(target.id) as billable(session_id)
    where not exists (
      select 1 from public.finance_ledger_entries e
      where e.session_id = billable.session_id and e.kind = 'REVENUE' and e.entry_type = 'REVERSAL'
    );
    total := billable_count * target.client_cpi;
    invoice_lines := jsonb_build_array(jsonb_build_object('quantity', billable_count, 'rate', target.client_cpi, 'amount', total));
  end if;
  if billable_count = 0 then
    raise exception using errcode = 'RO422', message = 'This project has no billable completes';
  end if;

  invoice_no := 'INV-' || target.project_code;
  invoice := jsonb_build_object(
    'number', invoice_no, 'issuedAt', invoice_issued_at, 'workspaceName', workspace_name,
    'projectCode', target.project_code, 'projectName', target.project_name, 'clientPo', target.client_po,
    'clientName', customer.name, 'clientAddress', customer.address, 'clientEmail', customer.contact_email,
    'currency', target.cpi_currency, 'total', total, 'lines', invoice_lines,
    'liveStarts', metrics.starts, 'reached', metrics.reached, 'grossCompletes', metrics.gross_completes,
    'validCompletes', metrics.completes, 'billableCompletes', billable_count
  );
  insert into public.project_invoices(project_id, organization_id, invoice_number, issued_at, snapshot)
    values (target.id, target.organization_id, invoice_no, invoice_issued_at, invoice);
  if target.status = 'ID_SUBMITTED' then
    update public.projects set status = 'INVOICED', updated_at = now() where id = target.id;
  end if;
  insert into public.audit_logs(organization_id, actor_user_id, action, entity_type, entity_id, metadata)
    values (target.organization_id, auth.uid(), 'PROJECT_INVOICE_ISSUED', 'PROJECT', target.id,
      jsonb_build_object('invoice_number', invoice_no, 'billable_completes', billable_count, 'project_code', target.project_code,
        'from', target.status, 'to', 'INVOICED'));
  return invoice;
end $$;

revoke all on function public.list_invoice_projects(uuid, text), public.issue_project_invoice(uuid, text) from public, anon;
grant execute on function public.list_invoice_projects(uuid, text), public.issue_project_invoice(uuid, text) to authenticated;
notify pgrst, 'reload schema';
