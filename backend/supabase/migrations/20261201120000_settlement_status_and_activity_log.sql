-- Status opłacenia wydatków, rozliczenie w ramach wydarzenia i historia zmian w grupie (task #15)
--
-- Model (jak w Splid):
--   * dług nie jest zapisany w bazie, tylko liczony na bieżąco z wydatków danego wydarzenia,
--   * spłata to zapis w settlements z settled = true (rekordów nie usuwamy ani nie zmieniamy),
--   * spłatę może zapisać tylko jedna ze stron (dłużnik albo wierzyciel),
--   * wydatek poprawia lub usuwa tylko jego autor albo osoba, która zapłaciła,
--   * każda zmiana w grupie trafia do activity_log (kto, co, kiedy, dane przed i po).

-- 1. Rozliczenia przypisane do wydarzenia
-- set null, żeby usunięcie wydarzenia nie kasowało historii spłat
alter table public.settlements
  add column event_id uuid references public.events(id) on delete set null;

create index settlements_event_idx on public.settlements (event_id) where event_id is not null;

-- 2. Historia spłat jest nienaruszalna: użytkownicy tylko czytają,
-- a zapis odbywa się wyłącznie przez funkcje poniżej (security definer)
drop policy "Członkowie grupy tworzą rozliczenia" on public.settlements;
drop policy "Członkowie grupy aktualizują rozliczenia" on public.settlements;
drop policy "Członkowie grupy usuwają rozliczenia" on public.settlements;

-- 3. Zapis spłaty w ramach wydarzenia (np. Ola oddaje Sebie 50 zł za Sylwestra)
create or replace function public.record_payment(
  p_event_id uuid,
  p_from_user uuid,
  p_to_user uuid,
  p_amount numeric
)
returns uuid as $$
declare
  v_user_id uuid := auth.uid();
  v_group_id uuid;
  v_settlement_id uuid;
begin
  if v_user_id is null then
    raise exception 'not_authenticated';
  end if;

  select group_id into v_group_id
  from public.events
  where id = p_event_id;

  if v_group_id is null or not public.is_group_member(v_group_id) then
    raise exception 'event_not_found_or_forbidden';
  end if;

  if v_user_id <> p_from_user and v_user_id <> p_to_user then
    raise exception 'not_a_settlement_party';
  end if;

  if p_amount is null or round(p_amount, 2) <= 0 then
    raise exception 'invalid_amount';
  end if;

  insert into public.settlements (group_id, event_id, from_user, to_user, amount, settled)
  values (v_group_id, p_event_id, p_from_user, p_to_user, round(p_amount, 2), true)
  returning id into v_settlement_id;

  return v_settlement_id;
end;
$$ language plpgsql security definer set search_path = '';

-- 4. Funkcje z #12 działają dalej, ale tylko dla stron rozliczenia
create or replace function public.create_settlement(
  p_group_id uuid,
  p_from_user uuid,
  p_to_user uuid,
  p_amount numeric,
  p_settled boolean default false
)
returns uuid as $$
declare
  v_user_id uuid := auth.uid();
  v_settlement_id uuid;
begin
  if v_user_id is null then
    raise exception 'not_authenticated';
  end if;

  if not public.is_group_member(p_group_id) then
    raise exception 'not_a_group_member';
  end if;

  if v_user_id <> p_from_user and v_user_id <> p_to_user then
    raise exception 'not_a_settlement_party';
  end if;

  insert into public.settlements (group_id, from_user, to_user, amount, settled)
  values (p_group_id, p_from_user, p_to_user, round(p_amount, 2), coalesce(p_settled, false))
  returning id into v_settlement_id;

  return v_settlement_id;
end;
$$ language plpgsql security definer set search_path = '';

create or replace function public.mark_settlement_paid(p_settlement_id uuid)
returns void as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'not_authenticated';
  end if;

  update public.settlements
  set settled = true
  where id = p_settlement_id
    and settled = false
    and v_user_id in (from_user, to_user)
    and public.is_group_member(group_id);

  if not found then
    raise exception 'settlement_not_found_or_forbidden';
  end if;
end;
$$ language plpgsql security definer set search_path = '';

-- 5. Bilans wydarzenia z uproszczonymi przelewami (jak w Splid)
-- Dla każdej osoby: saldo = zapłaciła - jej udział + spłaty oddane - spłaty otrzymane.
-- Plus = ma dostać pieniądze, minus = ma oddać. Algorytm łączy największego dłużnika
-- z największym wierzycielem, więc wychodzi najwyżej (liczba osób - 1) przelewów.
create or replace function public.get_event_balances(p_event_id uuid)
returns table (
  from_user uuid,
  from_display_name text,
  to_user uuid,
  to_display_name text,
  amount numeric(12, 2)
) as $$
#variable_conflict use_column
declare
  v_group_id uuid;
  v_debtors uuid[];
  v_debts numeric[];
  v_creditors uuid[];
  v_credits numeric[];
  v_transfer numeric;
  i int := 1;
  j int := 1;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated';
  end if;

  select ev.group_id into v_group_id
  from public.events ev
  where ev.id = p_event_id;

  if v_group_id is null or not public.is_group_member(v_group_id) then
    raise exception 'event_not_found_or_forbidden';
  end if;

  with flows as (
    -- płacący ma dostać całą kwotę wydatku
    select e.paid_by as user_id, e.amount as delta
    from public.expenses e
    where e.event_id = p_event_id
    union all
    -- każdy uczestnik jest winien swój udział
    select es.user_id, -es.amount
    from public.expense_splits es
    join public.expenses e on e.id = es.expense_id
    where e.event_id = p_event_id
    union all
    -- spłata: oddający zmniejsza swój dług, otrzymujący ma dostać mniej
    select s.from_user, s.amount
    from public.settlements s
    where s.event_id = p_event_id and s.settled
    union all
    select s.to_user, -s.amount
    from public.settlements s
    where s.event_id = p_event_id and s.settled
  ),
  net as (
    select f.user_id, sum(f.delta) as balance
    from flows f
    group by f.user_id
  )
  select
    array_agg(n.user_id order by n.balance asc) filter (where n.balance <= -0.01),
    array_agg(-n.balance order by n.balance asc) filter (where n.balance <= -0.01),
    array_agg(n.user_id order by n.balance desc) filter (where n.balance >= 0.01),
    array_agg(n.balance order by n.balance desc) filter (where n.balance >= 0.01)
  into v_debtors, v_debts, v_creditors, v_credits
  from net n;

  while i <= coalesce(array_length(v_debtors, 1), 0)
        and j <= coalesce(array_length(v_creditors, 1), 0) loop
    v_transfer := least(v_debts[i], v_credits[j]);

    if v_transfer >= 0.01 then
      from_user := v_debtors[i];
      to_user := v_creditors[j];
      amount := v_transfer;
      select p.display_name into from_display_name from public.profiles p where p.id = v_debtors[i];
      select p.display_name into to_display_name from public.profiles p where p.id = v_creditors[j];
      return next;
    end if;

    v_debts[i] := v_debts[i] - v_transfer;
    v_credits[j] := v_credits[j] - v_transfer;

    if v_debts[i] < 0.01 then
      i := i + 1;
    end if;
    if v_credits[j] < 0.01 then
      j := j + 1;
    end if;
  end loop;
end;
$$ language plpgsql stable set search_path = '';

-- 6. Wydatek poprawia lub usuwa tylko autor albo płacący (pozostali tylko widzą)
drop policy "Członkowie grupy edytują wydatki" on public.expenses;
drop policy "Członkowie grupy usuwają wydatki" on public.expenses;
drop policy "Członkowie grupy edytują podziały wydatków" on public.expense_splits;
drop policy "Członkowie grupy usuwają podziały wydatków" on public.expense_splits;

create policy "Autor lub płacący edytuje wydatek"
  on public.expenses for update
  to authenticated
  using (public.is_group_member(group_id) and auth.uid() in (created_by, paid_by))
  with check (public.is_group_member(group_id) and auth.uid() in (created_by, paid_by));

create policy "Autor lub płacący usuwa wydatek"
  on public.expenses for delete
  to authenticated
  using (public.is_group_member(group_id) and auth.uid() in (created_by, paid_by));

create policy "Autor lub płacący edytuje podział wydatku"
  on public.expense_splits for update
  to authenticated
  using (exists (
    select 1 from public.expenses e
    where e.id = expense_id and public.is_group_member(e.group_id)
      and auth.uid() in (e.created_by, e.paid_by)
  ))
  with check (exists (
    select 1 from public.expenses e
    where e.id = expense_id and public.is_group_member(e.group_id)
      and auth.uid() in (e.created_by, e.paid_by)
  ));

create policy "Autor lub płacący usuwa podział wydatku"
  on public.expense_splits for delete
  to authenticated
  using (exists (
    select 1 from public.expenses e
    where e.id = expense_id and public.is_group_member(e.group_id)
      and auth.uid() in (e.created_by, e.paid_by)
  ));

-- 7. Historia zmian w grupie (kto, co i kiedy zrobił), do wyświetlenia w kolejnych sprintach
create table public.activity_log (
  id bigint generated always as identity primary key,
  group_id uuid references public.groups(id) on delete cascade not null,
  actor_id uuid references public.profiles(id) on delete set null,
  action text not null check (action in ('insert', 'update', 'delete')),
  table_name text not null,
  record_id uuid,
  old_data jsonb,
  new_data jsonb,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

create index activity_log_group_created_idx on public.activity_log (group_id, created_at desc);

alter table public.activity_log enable row level security;

-- Czytają członkowie grupy; nikt nie zapisuje ręcznie (tylko trigger poniżej)
create policy "Członkowie grupy widzą historię zmian"
  on public.activity_log for select
  to authenticated
  using (public.is_group_member(group_id));

-- 8. Trigger zapisujący każdą zmianę. security definer, bo użytkownicy nie mają prawa zapisu do activity_log.
create or replace function public.log_activity()
returns trigger as $$
declare
  v_row jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  v_group_id uuid;
begin
  -- Aktualizacja, która niczego nie zmieniła, nie trafia do historii
  if tg_op = 'UPDATE' and to_jsonb(old) = to_jsonb(new) then
    return null;
  end if;

  v_group_id := case tg_table_name
    when 'groups' then (v_row->>'id')::uuid
    when 'expense_splits' then (select e.group_id from public.expenses e where e.id = (v_row->>'expense_id')::uuid)
    when 'event_rsvps' then (select ev.group_id from public.events ev where ev.id = (v_row->>'event_id')::uuid)
    else (v_row->>'group_id')::uuid
  end;

  -- Przy usuwaniu całej grupy (lub wydatku razem z podziałami) rodzic już nie istnieje: pomijamy wpis
  if v_group_id is null or not exists (select 1 from public.groups g where g.id = v_group_id) then
    return null;
  end if;

  insert into public.activity_log (group_id, actor_id, action, table_name, record_id, old_data, new_data)
  values (
    v_group_id,
    auth.uid(),
    lower(tg_op),
    tg_table_name,
    coalesce(v_row->>'id', v_row->>'expense_id', v_row->>'event_id')::uuid,
    case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end,
    case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end
  );

  return null;
end;
$$ language plpgsql security definer set search_path = '';

create trigger log_groups_activity
  after insert or update or delete on public.groups
  for each row execute procedure public.log_activity();

create trigger log_events_activity
  after insert or update or delete on public.events
  for each row execute procedure public.log_activity();

create trigger log_event_rsvps_activity
  after insert or update or delete on public.event_rsvps
  for each row execute procedure public.log_activity();

create trigger log_expenses_activity
  after insert or update or delete on public.expenses
  for each row execute procedure public.log_activity();

create trigger log_expense_splits_activity
  after insert or update or delete on public.expense_splits
  for each row execute procedure public.log_activity();

create trigger log_settlements_activity
  after insert or update or delete on public.settlements
  for each row execute procedure public.log_activity();

-- 9. Uprawnienia do funkcji: tylko zalogowani
revoke execute on function public.record_payment(uuid, uuid, uuid, numeric) from public, anon;
revoke execute on function public.get_event_balances(uuid) from public, anon;
grant execute on function public.record_payment(uuid, uuid, uuid, numeric) to authenticated;
grant execute on function public.get_event_balances(uuid) to authenticated;

-- 10. Realtime dla historii zmian (frontend będzie mógł odświeżać ją na żywo)
alter publication supabase_realtime add table public.activity_log;
