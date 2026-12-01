-- Dyspozycyjność członków grupy (task #18, epik #5 Dyspozycyjność)
--
-- Model:
--   * użytkownik zaznacza całe dni, w których jest dostępny – osobno dla każdej grupy,
--   * jeden wiersz = "ta osoba może tego dnia w tej grupie"; brak wiersza = nie może,
--   * get_group_availability zwraca dla każdego dnia: ilu członków może, kto i czy wszyscy –
--     frontend zamienia to na nasycenie koloru (mapa ciepła).

-- 1. Tabela dyspozycyjności
create table public.availability (
  group_id uuid references public.groups(id) on delete cascade not null,
  user_id uuid references public.profiles(id) on delete cascade not null default auth.uid(),
  day date not null,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  primary key (group_id, user_id, day)
);

-- Pobieranie dyspozycyjności grupy w zakresie dat (np. jeden miesiąc)
create index availability_group_day_idx on public.availability (group_id, day);

-- 2. RLS: członkowie grupy widzą dyspozycyjność wszystkich członków; każdy zmienia tylko swoją
alter table public.availability enable row level security;

create policy "Członkowie grupy widzą dyspozycyjność"
  on public.availability for select
  to authenticated
  using (public.is_group_member(group_id));

create policy "Członek zaznacza własną dyspozycyjność"
  on public.availability for insert
  to authenticated
  with check (user_id = auth.uid() and public.is_group_member(group_id));

create policy "Członek usuwa własną dyspozycyjność"
  on public.availability for delete
  to authenticated
  using (user_id = auth.uid());

-- 3. Zapis przedziału dni naraz (np. przeciągnięcie myszką od 16 do 21)
-- p_available = true zaznacza dni jako dostępne, false je odznacza. Zwraca liczbę zmienionych dni.
create or replace function public.set_availability_range(
  p_group_id uuid,
  p_from date,
  p_to date,
  p_available boolean default true
)
returns integer as $$
declare
  v_user_id uuid := auth.uid();
  v_count integer;
begin
  if v_user_id is null then
    raise exception 'not_authenticated';
  end if;

  if not public.is_group_member(p_group_id) then
    raise exception 'not_a_group_member';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'invalid_date_range';
  end if;

  -- Zabezpieczenie przed przypadkowym zaznaczeniem tysięcy dni
  if p_to - p_from > 366 then
    raise exception 'date_range_too_long';
  end if;

  if p_available then
    insert into public.availability (group_id, user_id, day)
    select p_group_id, v_user_id, d::date
    from generate_series(p_from, p_to, interval '1 day') as d
    on conflict do nothing;
  else
    delete from public.availability a
    where a.group_id = p_group_id
      and a.user_id = v_user_id
      and a.day between p_from and p_to;
  end if;

  get diagnostics v_count = row_count;
  return v_count;
end;
$$ language plpgsql set search_path = '';

-- 4. Mapa dyspozycyjności grupy: jeden wiersz na każdy dzień z zakresu (także dni bez nikogo).
-- Liczą się tylko obecni członkowie – po opuszczeniu grupy czyjeś zaznaczenia przestają się liczyć.
--   available_count – ilu członków może tego dnia,
--   member_count    – ilu członków ma grupa,
--   available_users – kto dokładnie może,
--   everyone        – czy mogą wszyscy (wspólny termin).
create or replace function public.get_group_availability(
  p_group_id uuid,
  p_from date,
  p_to date
)
returns table (
  day date,
  available_count integer,
  member_count integer,
  available_users uuid[],
  everyone boolean
) as $$
#variable_conflict use_column
declare
  v_members uuid[];
begin
  if auth.uid() is null then
    raise exception 'not_authenticated';
  end if;

  if not public.is_group_member(p_group_id) then
    raise exception 'not_a_group_member';
  end if;

  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'invalid_date_range';
  end if;

  select g.members into v_members
  from public.groups g
  where g.id = p_group_id;

  return query
  select
    d::date as day,
    count(a.user_id)::integer as available_count,
    coalesce(array_length(v_members, 1), 0) as member_count,
    coalesce(array_agg(a.user_id order by a.user_id) filter (where a.user_id is not null), array[]::uuid[]) as available_users,
    count(a.user_id) = coalesce(array_length(v_members, 1), 0) as everyone
  from generate_series(p_from, p_to, interval '1 day') as d
  left join public.availability a
    on a.group_id = p_group_id
   and a.day = d::date
   and a.user_id = any(v_members)
  group by d
  order by d;
end;
$$ language plpgsql stable set search_path = '';

-- 5. Uprawnienia do funkcji: tylko zalogowani
revoke execute on function public.set_availability_range(uuid, date, date, boolean) from public, anon;
revoke execute on function public.get_group_availability(uuid, date, date) from public, anon;
grant execute on function public.set_availability_range(uuid, date, date, boolean) to authenticated;
grant execute on function public.get_group_availability(uuid, date, date) to authenticated;

-- 6. Realtime: mapa u innych odświeża się na żywo, gdy ktoś zaznaczy dzień
alter publication supabase_realtime add table public.availability;
alter table public.availability replica identity full;
