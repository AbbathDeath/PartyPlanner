-- Zdjęcia paragonów: przechowywanie i dostęp (task #21)
--
-- Model:
--   * plik leży w prywatnym buckecie Storage "receipts" pod ścieżką <group_id>/<expense_id>/<plik>,
--   * wydatek ma najwyżej jeden paragon: expenses.receipt_path wskazuje plik w buckecie,
--   * zdjęcie dodaje i odpina autor wydatku albo osoba, która zapłaciła (jak przy edycji wydatku),
--   * zdjęcie widzą członkowie grupy, dopóki paragon nie trafił do archiwum,
--   * receipt_archived_at ustawia osobna logika po pełnym opłaceniu wydatku; od tej chwili
--     pliku nie da się już odczytać ani podmienić.

-- 1. Bucket na paragony: prywatny, do 5 MB, tylko obrazy
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- 2. Paragon przy wydatku
alter table public.expenses
  add column receipt_path text,
  add column receipt_archived_at timestamp with time zone;

-- Ścieżka zawsze prowadzi do folderu tego wydatku, więc nie da się wskazać cudzego pliku
alter table public.expenses
  add constraint expenses_receipt_path_matches_expense check (
    receipt_path is null
    or (
      starts_with(receipt_path, group_id::text || '/' || id::text || '/')
      and char_length(receipt_path) > char_length(group_id::text || '/' || id::text || '/')
    )
  );

-- 3. Kolumny paragonu zmieniają tylko funkcje poniżej (security definer).
-- Bezpośrednia edycja wydatku obejmuje wyłącznie jego dane, żeby nikt nie cofnął archiwizacji.
revoke update on public.expenses from anon, authenticated;
grant update (group_id, event_id, title, amount, paid_by) on public.expenses to authenticated;

-- 4. Widok wydatku rozszerzony o paragon.
-- receipt_path jest puste po archiwizacji; receipt_archived_at mówi, że zdjęcie było i zniknęło.
create or replace view public.expenses_details
with (security_invoker = true) as
select
  e.id,
  e.group_id,
  e.event_id,
  e.title,
  e.amount,
  e.paid_by,
  e.created_by,
  e.created_at,
  coalesce(array_agg(es.user_id order by es.user_id) filter (where es.user_id is not null), array[]::uuid[]) as participants,
  coalesce(jsonb_object_agg(es.user_id::text, es.amount) filter (where es.user_id is not null), '{}'::jsonb) as splits,
  case when e.receipt_archived_at is null then e.receipt_path end as receipt_path,
  e.receipt_archived_at
from public.expenses e
left join public.expense_splits es on es.expense_id = e.id
group by e.id;

-- 5. Dostęp do plików w buckecie. Folder pliku wyznacza grupę i wydatek: <group_id>/<expense_id>/<plik>
create policy "Członkowie grupy widzą zdjęcia paragonów"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'receipts'
    and exists (
      select 1 from public.expenses e
      where e.group_id::text = (storage.foldername(name))[1]
        and e.id::text = (storage.foldername(name))[2]
        and e.receipt_archived_at is null
        and public.is_group_member(e.group_id)
    )
  );

create policy "Autor lub płacący dodaje zdjęcie paragonu"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'receipts'
    and exists (
      select 1 from public.expenses e
      where e.group_id::text = (storage.foldername(name))[1]
        and e.id::text = (storage.foldername(name))[2]
        and e.receipt_archived_at is null
        and public.is_group_member(e.group_id)
        and auth.uid() in (e.created_by, e.paid_by)
    )
  );

create policy "Autor lub płacący usuwa zdjęcie paragonu"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'receipts'
    and exists (
      select 1 from public.expenses e
      where e.group_id::text = (storage.foldername(name))[1]
        and e.id::text = (storage.foldername(name))[2]
        and e.receipt_archived_at is null
        and public.is_group_member(e.group_id)
        and auth.uid() in (e.created_by, e.paid_by)
    )
  );

-- 6. Przypięcie wgranego pliku do wydatku
create or replace function public.set_expense_receipt(p_expense_id uuid, p_path text)
returns void as $$
declare
  v_user_id uuid := auth.uid();
  v_expense public.expenses%rowtype;
  v_prefix text;
begin
  if v_user_id is null then
    raise exception 'not_authenticated';
  end if;

  select * into v_expense
  from public.expenses
  where id = p_expense_id;

  if v_expense.id is null or not public.is_group_member(v_expense.group_id) then
    raise exception 'expense_not_found_or_forbidden';
  end if;

  if v_user_id is distinct from v_expense.created_by and v_user_id <> v_expense.paid_by then
    raise exception 'not_expense_editor';
  end if;

  if v_expense.receipt_archived_at is not null then
    raise exception 'receipt_archived';
  end if;

  v_prefix := v_expense.group_id::text || '/' || v_expense.id::text || '/';

  if p_path is null
     or not starts_with(p_path, v_prefix)
     or char_length(p_path) <= char_length(v_prefix) then
    raise exception 'invalid_receipt_path';
  end if;

  if not exists (
    select 1 from storage.objects o
    where o.bucket_id = 'receipts' and o.name = p_path
  ) then
    raise exception 'receipt_file_not_found';
  end if;

  update public.expenses
  set receipt_path = p_path
  where id = p_expense_id;
end;
$$ language plpgsql security definer set search_path = '';

-- 7. Odpięcie paragonu od wydatku.
-- Zwraca ścieżkę odpiętego pliku (albo null), żeby frontend mógł go usunąć ze Storage:
-- plików nie da się kasować z poziomu SQL, tylko przez Storage API.
create or replace function public.remove_expense_receipt(p_expense_id uuid)
returns text as $$
declare
  v_user_id uuid := auth.uid();
  v_expense public.expenses%rowtype;
begin
  if v_user_id is null then
    raise exception 'not_authenticated';
  end if;

  select * into v_expense
  from public.expenses
  where id = p_expense_id;

  if v_expense.id is null or not public.is_group_member(v_expense.group_id) then
    raise exception 'expense_not_found_or_forbidden';
  end if;

  if v_user_id is distinct from v_expense.created_by and v_user_id <> v_expense.paid_by then
    raise exception 'not_expense_editor';
  end if;

  if v_expense.receipt_archived_at is not null then
    raise exception 'receipt_archived';
  end if;

  update public.expenses
  set receipt_path = null
  where id = p_expense_id;

  return v_expense.receipt_path;
end;
$$ language plpgsql security definer set search_path = '';

-- 8. Uprawnienia do funkcji: tylko zalogowani
revoke execute on function public.set_expense_receipt(uuid, text) from public, anon;
revoke execute on function public.remove_expense_receipt(uuid) from public, anon;
grant execute on function public.set_expense_receipt(uuid, text) to authenticated;
grant execute on function public.remove_expense_receipt(uuid) to authenticated;
