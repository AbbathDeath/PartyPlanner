-- Automatyczna archiwizacja paragonu po pełnym opłaceniu wydatku (task #21, cz. 2)
--
-- Logika spłaty:
--   * Spłaty w `settlements` są rejestrowane per para (from_user -> to_user) w ramach wydarzenia
--     (`event_id`) lub ogólnie w grupie (`event_id is null`).
--   * Wydatek uznajemy za opłacony w całości, gdy żaden z jego uczestników (poza `paid_by`)
--     nie ma już niespłaconego salda wobec `paid_by` w tym samym zakresie (`event_id` lub brak `event_id`),
--     czyli: dla każdego dłużnika wydatku łączna kwota jego spłat do `paid_by` >= łączna kwota jego
--     udziałów w wydatkach opłaconych przez `paid_by` w danym zakresie.
--   * Po spełnieniu warunku trigger `security definer` ustawia `expenses.receipt_archived_at`,
--     co odcina dostęp do pliku w buckecie "receipts" i ukrywa `receipt_path` w `expenses_details`.

-- 1. Funkcja sprawdzająca, czy dany wydatek jest w całości opłacony
create or replace function public.is_expense_settled(p_expense_id uuid)
returns boolean as $$
declare
  v_expense public.expenses%rowtype;
  v_has_unpaid_debtor boolean;
begin
  select * into v_expense
  from public.expenses
  where id = p_expense_id;

  if v_expense.id is null then
    return false;
  end if;

  -- Jeśli jedynym uczestnikiem wydatku jest osoba, która zapłaciła, nie ma żadnych długów do spłaty
  if not exists (
    select 1
    from public.expense_splits es
    where es.expense_id = p_expense_id
      and es.user_id <> v_expense.paid_by
      and es.amount >= 0.01
  ) then
    return true;
  end if;

  -- Sprawdzamy każdego dłużnika tego wydatku:
  -- czy jego łączne spłaty do `paid_by` w tym samym zakresie (event_id lub bez event_id)
  -- pokrywają wszystkie jego udziały w wydatkach zapłaconych przez `paid_by` w tym zakresie.
  select exists (
    select 1
    from public.expense_splits target_es
    where target_es.expense_id = p_expense_id
      and target_es.user_id <> v_expense.paid_by
      and target_es.amount >= 0.01
      and (
        -- Suma wszystkich zobowiązań tego dłużnika wobec `paid_by` w danym zakresie
        coalesce((
          select sum(es.amount)
          from public.expense_splits es
          join public.expenses e on e.id = es.expense_id
          where e.group_id = v_expense.group_id
            and e.event_id is not distinct from v_expense.event_id
            and e.paid_by = v_expense.paid_by
            and es.user_id = target_es.user_id
        ), 0)
        -
        -- Pomniejszona o zatwierdzone spłaty od tego dłużnika do `paid_by` w danym zakresie
        coalesce((
          select sum(s.amount)
          from public.settlements s
          where s.group_id = v_expense.group_id
            and s.event_id is not distinct from v_expense.event_id
            and s.from_user = target_es.user_id
            and s.to_user = v_expense.paid_by
            and s.settled = true
        ), 0)
      ) >= 0.01
  ) into v_has_unpaid_debtor;

  return not v_has_unpaid_debtor;
end;
$$ language plpgsql stable security definer set search_path = '';

revoke execute on function public.is_expense_settled(uuid) from public, anon;
grant execute on function public.is_expense_settled(uuid) to authenticated;

-- 2. Funkcja pomocnicza archiwizująca paragony opłaconych wydatków w danej grupie/wydarzeniu
-- security definer, ponieważ użytkownicy nie mają bezpośredniego uprawnienia UPDATE do `receipt_archived_at`
create or replace function public.archive_settled_expenses_for_scope(
  p_group_id uuid,
  p_event_id uuid
)
returns void as $$
begin
  update public.expenses e
  set receipt_archived_at = timezone('utc'::text, now())
  where e.group_id = p_group_id
    and e.event_id is not distinct from p_event_id
    and e.receipt_archived_at is null
    and public.is_expense_settled(e.id);
end;
$$ language plpgsql security definer set search_path = '';

revoke execute on function public.archive_settled_expenses_for_scope(uuid, uuid) from public, anon;

-- 3. Trigger na `settlements`: po zapisaniu lub zatwierdzeniu spłaty archiwizuje paragony opłaconych wydatków
create or replace function public.trg_archive_receipts_on_settlement()
returns trigger as $$
begin
  if new.settled = true and (tg_op = 'INSERT' or old.settled = false) then
    perform public.archive_settled_expenses_for_scope(new.group_id, new.event_id);
  end if;

  return new;
end;
$$ language plpgsql security definer set search_path = '';

create trigger on_settlement_archive_receipts
  after insert or update of settled on public.settlements
  for each row execute procedure public.trg_archive_receipts_on_settlement();

-- 4. Blokada podpięcia paragonu do wydatku, który już w momencie wgrywania jest opłacony
create or replace function public.trg_prevent_receipt_on_settled_expense()
returns trigger as $$
begin
  if new.receipt_path is not null
     and new.receipt_path is distinct from old.receipt_path
     and public.is_expense_settled(new.id) then
    raise exception 'expense_already_settled';
  end if;

  return new;
end;
$$ language plpgsql security definer set search_path = '';

create trigger on_expense_prevent_receipt_if_settled
  before update of receipt_path on public.expenses
  for each row execute procedure public.trg_prevent_receipt_on_settled_expense();

-- 5. Jednorazowe przeliczenie dla istniejących już danych w bazie
do $$
declare
  r record;
begin
  for r in
    select distinct group_id, event_id
    from public.expenses
    where receipt_archived_at is null
  loop
    perform public.archive_settled_expenses_for_scope(r.group_id, r.event_id);
  end loop;
end;
$$;