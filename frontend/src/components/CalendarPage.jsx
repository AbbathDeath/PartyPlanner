import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate } from 'react-router';
import { Calendar, dateFnsLocalizer, Views } from 'react-big-calendar';
import { format, parse, parseISO, startOfWeek, getDay, startOfMonth, endOfMonth, endOfWeek, startOfToday, endOfDay } from 'date-fns';
import { pl } from 'date-fns/locale';
import 'react-big-calendar/lib/css/react-big-calendar.css';

import { UserAuth } from '../Context/AuthContext';
// TODO: Upewnij się, że ta ścieżka do Twojego klienta Supabase jest poprawna!
import { supabase } from "../Context/supabaseClient";
import {
  availabilityErrorMessage,
  fetchGroupAvailability,
  setAvailabilityRange,
  subscribeToAvailability,
} from '../Context/availabilityApi';
import { fetchGroup, fetchProfiles } from '../Context/groupsApi';

// --- Dyspozycyjność (task #17) ---
// Daty jako tekst 'YYYY-MM-DD' – tak samo jak w bazie; porównywanie tekstów działa jak porównywanie dat
const toKey = (date) => format(date, 'yyyy-MM-dd');

// Im więcej osób może danego dnia, tym mocniejszy fiolet (jak nakładające się warstwy).
// Fiolet, żeby nie mylił się z niebieskimi wydarzeniami.
// 5 wyraźnych stopni co 20% grupy: do 20%, do 40%, do 60%, do 80%, do 100%
const HEAT_STEPS = [0.15, 0.32, 0.5, 0.68, 0.88];
const heatColor = (ratio) => {
  const step = Math.min(Math.max(Math.ceil(ratio * 5), 1), 5); // np. 1/3 = 33% -> stopień 2
  return `rgba(124, 58, 237, ${HEAT_STEPS[step - 1]})`;
};
const GOLD_BORDER = 'inset 0 0 0 3px #fbbf24';

// Każdy kafelek dnia dostaje klasę "av-day-YYYY-MM-DD", żeby pędzel wiedział, nad którym dniem jest kursor
const DAY_CLASS_PREFIX = 'av-day-';
const dayKeyAtPoint = (x, y) => {
  for (const el of document.elementsFromPoint(x, y)) {
    const cell = el.closest(`[class*="${DAY_CLASS_PREFIX}"]`);
    if (cell) {
      const match = cell.className.match(/av-day-(\d{4}-\d{2}-\d{2})/);
      if (match) return match[1];
    }
  }
  return null;
};


const locales = { pl };
const localizer = dateFnsLocalizer({
  format,
  parse,
  startOfWeek: () => startOfWeek(new Date(), { weekStartsOn: 1 }),
  getDay,
  locales,
});

// Jedyny widok to miesiąc, więc w pasku nie ma przełącznika widoków.
// Siatka 3 kolumn trzyma nazwę miesiąca na środku.
const CustomToolbar = ({ label, onNavigate }) => {
  return (
    <div className="flex flex-col md:grid md:grid-cols-3 items-center mb-6 gap-4 bg-white p-4 rounded-xl shadow-sm border border-gray-100 select-none">
      <div className="flex items-center gap-2">
        <button onClick={() => onNavigate('PREV')} className="px-3 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg font-medium transition cursor-pointer">&larr; Poprzedni</button>
        <button onClick={() => onNavigate('TODAY')} className="px-4 py-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-lg font-bold transition cursor-pointer">Dzisiaj</button>
        <button onClick={() => onNavigate('NEXT')} className="px-3 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg font-medium transition cursor-pointer">Następny &rarr;</button>
      </div>
      <div className="text-2xl font-extrabold text-gray-800 capitalize text-center">{label}</div>
      <div className="hidden md:block" />
    </div>
  );
};

export default function CalendarPage() {
  const { groupId } = useParams();
  const navigate = useNavigate();
  const { session } = UserAuth();

  const [currentDate, setCurrentDate] = useState(new Date());
  const [currentView, setCurrentView] = useState(Views.MONTH);
  const [events, setEvents] = useState([]);
  
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [editingEventId, setEditingEventId] = useState(null);

  const [formData, setFormData] = useState({
    title: '', date: '', startTime: '12:00', location: '', description: ''
  });

  // --- Dyspozycyjność ---
  const myId = session?.user?.id;
  const [availabilityMode, setAvailabilityMode] = useState(false);
  const [availability, setAvailability] = useState({});
  const [availabilityError, setAvailabilityError] = useState('');
  const [availabilityBusy, setAvailabilityBusy] = useState(false);

  // Zakres dni widocznych w siatce miesiąca (obejmuje też widok tygodnia i dnia)
  const rangeFrom = toKey(startOfWeek(startOfMonth(currentDate), { weekStartsOn: 1 }));
  const rangeTo = toKey(endOfWeek(endOfMonth(currentDate), { weekStartsOn: 1 }));
  const todayKey = toKey(startOfToday());

  const loadAvailability = useCallback(async () => {
    try {
      const rows = await fetchGroupAvailability(groupId, rangeFrom, rangeTo);
      setAvailability(Object.fromEntries(rows.map((row) => [row.day, row])));
    } catch (err) {
      console.error("Błąd pobierania dyspozycyjności:", err);
      setAvailabilityError("Nie udało się pobrać dyspozycyjności grupy");
    }
  }, [groupId, rangeFrom, rangeTo]);

  // Pobranie dyspozycyjności dla oglądanego miesiąca; "cancelled" ignoruje spóźnioną odpowiedź
  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;

    fetchGroupAvailability(groupId, rangeFrom, rangeTo)
      .then((rows) => {
        if (!cancelled) setAvailability(Object.fromEntries(rows.map((row) => [row.day, row])));
      })
      .catch((err) => {
        console.error("Błąd pobierania dyspozycyjności:", err);
        if (!cancelled) setAvailabilityError("Nie udało się pobrać dyspozycyjności grupy");
      });

    return () => { cancelled = true; };
  }, [groupId, rangeFrom, rangeTo]);

  // Realtime: gdy ktoś inny zaznaczy dzień, kolory odświeżają się same
  useEffect(() => {
    if (!groupId) return;
    return subscribeToAvailability(groupId, () => loadAvailability());
  }, [groupId, loadAvailability]);

  // Czy zalogowany użytkownik może tego dnia – według bazy
  const savedMine = useCallback(
    (key) => availability[key]?.available_users?.includes(myId) ?? false,
    [availability, myId]
  );

  // Szkic zmian w trybie zaznaczania: { 'YYYY-MM-DD': true (zaznacz) / false (odznacz) }.
  // Nic nie idzie do bazy, dopóki użytkownik nie kliknie "Zatwierdź".
  const [draft, setDraft] = useState({});

  // Panel szczegółów dnia (stan; logika panelu jest niżej)
  const [panelDay, setPanelDay] = useState(null);   // otwarty dzień albo null (panel schowany)
  const [shownDay, setShownDay] = useState(null);   // treść panelu – zostaje podczas animacji chowania
  const [panelExtraInfo, setPanelExtraInfo] = useState(null); // dyspozycyjność dnia spoza oglądanego miesiąca
  const [members, setMembers] = useState([]);       // [{ id, name }] członkowie grupy

  // Czy użytkownik może tego dnia – z uwzględnieniem niezapisanego szkicu
  const isMine = useCallback(
    (key) => (key in draft ? draft[key] : savedMine(key)),
    [draft, savedMine]
  );

  // Dane dnia do wyświetlenia: liczba osób z bazy poprawiona o mój szkic
  const dayInfo = useCallback((key) => {
    const info = availability[key];
    if (!info) return null;
    const count = info.available_count - (savedMine(key) ? 1 : 0) + (isMine(key) ? 1 : 0);
    return { count, ratio: info.member_count ? count / info.member_count : 0, everyone: count > 0 && count === info.member_count };
  }, [availability, savedMine, isMine]);

  // --- Pędzel ---
  // LPM: klik albo przytrzymanie i przejazd -> dni się zaznaczają (LPM nigdy nie odznacza)
  // PPM: klik albo przytrzymanie i przejazd -> dni się odznaczają (gumka)
  const strokeRef = useRef(null); // { add: true/false } podczas trzymania przycisku

  const paintDay = useCallback((key) => {
    const stroke = strokeRef.current;
    if (!stroke || !key || key < todayKey) return;
    setDraft((prev) => {
      const next = { ...prev };
      // Jeśli wracamy do stanu z bazy, zmiana znika ze szkicu
      if (savedMine(key) === stroke.add) delete next[key];
      else next[key] = stroke.add;
      return next;
    });
  }, [todayKey, savedMine]);

  const handlePaintStart = (e) => {
    if (!availabilityMode || (e.button !== 0 && e.button !== 2)) return;
    const key = dayKeyAtPoint(e.clientX, e.clientY);
    if (!key) return;
    e.preventDefault();
    strokeRef.current = { add: e.button === 0 };
    paintDay(key);
  };

  const handlePaintMove = (e) => {
    if (!strokeRef.current) return;
    paintDay(dayKeyAtPoint(e.clientX, e.clientY));
  };

  useEffect(() => {
    const finish = () => { strokeRef.current = null; };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };
  }, []);

  // --- Wejście / wyjście z trybu ---
  const startAvailabilityMode = () => {
    setPanelDay(null); // panel szczegółów dnia zamykamy – w trybie zaznaczania potrzebne jest całe miejsce
    setDraft({});
    setAvailabilityError('');
    setAvailabilityMode(true);
  };

  const cancelAvailability = () => {
    setDraft({});
    setAvailabilityError('');
    setAvailabilityMode(false);
  };

  // Zatwierdzenie: kolejne dni z tą samą zmianą łączymy w przedziały (mniej zapytań do bazy)
  const confirmAvailability = async () => {
    const ranges = [];
    for (const key of Object.keys(draft).sort()) {
      const last = ranges[ranges.length - 1];
      const prevDay = last && toKey(new Date(new Date(`${key}T12:00:00`).getTime() - 24 * 60 * 60 * 1000));
      if (last && last.add === draft[key] && last.to === prevDay) last.to = key;
      else ranges.push({ from: key, to: key, add: draft[key] });
    }

    setAvailabilityError('');
    setAvailabilityBusy(true);
    try {
      await Promise.all(ranges.map((r) => setAvailabilityRange(groupId, r.from, r.to, r.add)));
      await loadAvailability();
      setDraft({});
      setAvailabilityMode(false);
    } catch (err) {
      console.error("Błąd zapisu dyspozycyjności:", err);
      setAvailabilityError(availabilityErrorMessage(err));
      await loadAvailability();
    } finally {
      setAvailabilityBusy(false);
    }
  };

  // "Wróć do grupy" w trybie zaznaczania porzuca niezapisany szkic
  const goBackToGroup = () => {
    if (availabilityMode) cancelAvailability();
    navigate(`/groups/${groupId}`);
  };

  // --- Panel szczegółów dnia (po kliknięciu w dzień poza trybem dyspozycyjności) ---
  const openDayPanel = useCallback((key) => {
    setShownDay(key);
    setPanelDay(key);
  }, []);
  const closeDayPanel = () => setPanelDay(null);

  // Imiona członków grupy (do listy "mogą / nie zaznaczyli")
  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    fetchGroup(groupId)
      .then(async (group) => {
        if (!group) return;
        const profiles = await fetchProfiles(group.members);
        const nameOf = (id) => {
          const p = profiles.find((profile) => profile.id === id);
          return p?.display_name || p?.email || 'Użytkownik';
        };
        if (!cancelled) setMembers(group.members.map((id) => ({ id, name: nameOf(id) })));
      })
      .catch((err) => console.error("Błąd pobierania członków grupy:", err));
    return () => { cancelled = true; };
  }, [groupId]);

  // Jeśli wybrany dzień nie jest w pobranym miesiącu, dociągamy jego dyspozycyjność osobno
  useEffect(() => {
    if (!shownDay || availability[shownDay]) return;
    let cancelled = false;
    fetchGroupAvailability(groupId, shownDay, shownDay)
      .then((rows) => { if (!cancelled) setPanelExtraInfo(rows[0] ?? null); })
      .catch((err) => console.error("Błąd pobierania dyspozycyjności dnia:", err));
    return () => { cancelled = true; };
  }, [shownDay, availability, groupId]);

  // Esc zamyka panel (o ile nie jest otwarte okno wydarzenia)
  useEffect(() => {
    if (!panelDay) return;
    const onKey = (e) => {
      if (e.key === 'Escape' && !isModalOpen && !selectedEvent) setPanelDay(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panelDay, isModalOpen, selectedEvent]);

  // Kliknięcie w dzień kalendarza (poza wydarzeniami i przyciskami) otwiera panel
  const handleCalendarClick = (e) => {
    if (availabilityMode || e.target.closest('.rbc-event, .rbc-show-more, button')) return;
    const key = dayKeyAtPoint(e.clientX, e.clientY);
    if (key) openDayPanel(key);
  };

  // Formularz nowego wydarzenia z wpisaną datą wybranego dnia
  const openAddModalForDay = (key) => {
    setEditingEventId(null);
    setFormData({ title: '', date: key, startTime: '18:00', location: '', description: '' });
    setIsModalOpen(true);
  };

  // Tło dnia: kolor zależny od liczby dostępnych osób, złota ramka gdy mogą wszyscy,
  // obwódka dla dnia otwartego w panelu
  const dayPropGetter = useCallback((date) => {
    const key = toKey(date);
    const className = DAY_CLASS_PREFIX + key;
    const info = dayInfo(key);
    const style = {};
    if (info && info.count > 0) {
      style.backgroundColor = heatColor(info.ratio);
      if (info.everyone) style.boxShadow = GOLD_BORDER;
    }
    if (key === panelDay) {
      style.outline = '3px solid #4f46e5';
      style.outlineOffset = '-3px';
    }
    return { className, style };
  }, [dayInfo, panelDay]);

  // W trybie dyspozycyjności wydarzenia są przygaszone i "przezroczyste" dla myszy,
  // żeby było widać kolory dni i dało się malować także po dniach z wydarzeniami
  const eventPropGetter = useCallback(() => (
    availabilityMode ? { style: { opacity: 0.3, filter: 'grayscale(1)', pointerEvents: 'none' } } : {}
  ), [availabilityMode]);

  // Nagłówek dnia w widoku miesiąca: numer dnia + ⭐ (wszyscy mogą) + ✓ (Ty możesz)
  const calendarComponents = useMemo(() => {
    const DateHeader = ({ date, label }) => {
      const key = toKey(date);
      const info = dayInfo(key);
      return (
        <div className={`flex justify-end items-center gap-1 pr-1 ${info && info.ratio > 0.5 ? 'text-white' : ''}`}>
          {info?.everyone && <span title="Wszyscy mogą">⭐</span>}
          {isMine(key) && <span className="font-bold" title="Ty możesz">✓</span>}
          {availabilityMode
            ? <span>{label}</span>
            : <button type="button" onClick={() => openDayPanel(key)} className="rbc-button-link">{label}</button>}
        </div>
      );
    };
    return { toolbar: CustomToolbar, month: { dateHeader: DateHeader } };
  }, [dayInfo, availabilityMode, isMine, openDayPanel]);

  // 1. POBIERANIE WYDARZEŃ Z SUPABASE
  const fetchEvents = async () => {
    if (!groupId) return;
    
    // Pobieramy wydarzenia wraz ze wszystkimi odpowiedziami RSVP
    const { data, error } = await supabase
      .from('events')
      .select('*, event_rsvps(*)')
      .eq('group_id', groupId);

    if (error) {
      console.error("Błąd pobierania wydarzeń:", error);
      return;
    }

    // Mapujemy dane z bazy na format wymagany przez react-big-calendar
    const formattedEvents = data.map(ev => {
      // Łączymy datę i czas z bazy
      const startDateTime = new Date(`${ev.event_date}T${ev.event_time || '12:00:00'}`);
      // Z racji braku end_time w bazie, zakładamy domyślnie 1 godzinę czasu trwania,
      // ale nigdy dłużej niż do końca dnia – wydarzenie o 23:30 nie "przeskakuje" na następny dzień
      const endDateTime = new Date(Math.min(startDateTime.getTime() + 60 * 60 * 1000, endOfDay(startDateTime).getTime()));

      return {
        ...ev,
        start: startDateTime,
        end: endDateTime,
      };
    });

    setEvents(formattedEvents);
  };

  useEffect(() => {
    fetchEvents();
    // Nasłuchiwanie na zmiany Realtime (kolega włączył to w SQL!)
    const channel = supabase
      .channel('public:events')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'events' }, () => { fetchEvents(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'event_rsvps' }, () => { fetchEvents(); })
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [groupId]);

  const handleInputChange = (e) => setFormData(prev => ({ ...prev, [e.target.name]: e.target.value }));

  const openAddModal = () => {
    setEditingEventId(null);
    setFormData({ title: '', date: '', startTime: '12:00', location: '', description: '' });
    setIsModalOpen(true);
  };

  const openEditModal = () => {
    if (!selectedEvent) return;
    setEditingEventId(selectedEvent.id);
    setFormData({
      title: selectedEvent.title,
      date: selectedEvent.event_date,
      startTime: selectedEvent.event_time ? selectedEvent.event_time.substring(0, 5) : '12:00',
      location: selectedEvent.location || '',
      description: selectedEvent.description || ''
    });
    setSelectedEvent(null);
    setIsModalOpen(true);
  };

  // 2. ZAPISYWANIE I EDYCJA WYDARZEŃ
  // 2. ZAPISYWANIE I EDYCJA WYDARZEŃ
  const handleSaveEvent = async (e) => {
    e.preventDefault();
    if (!formData.title || !formData.date) return;

    const eventPayload = {
      group_id: groupId,
      title: formData.title,
      event_date: formData.date,
      event_time: `${formData.startTime}:00`,
      location: formData.location,
      description: formData.description,
      // Dodajemy jawnie ID twórcy, żeby spełnić politykę RLS kolegi
      created_by: session?.user?.id 
    };

    if (editingEventId) {
      const { error } = await supabase.from('events').update(eventPayload).eq('id', editingEventId);
      if (error) {
        alert("Błąd edycji: " + error.message);
        console.error("Szczegóły błędu:", error);
        return; // Zatrzymujemy działanie
      }
    } else {
      const { error } = await supabase.from('events').insert([eventPayload]);
      if (error) {
        alert("Błąd dodawania: " + error.message);
        console.error("Szczegóły błędu:", error);
        return; // Zatrzymujemy działanie
      }
    }
    
    setIsModalOpen(false);
    fetchEvents(); // Odśwież widok
  };
  // 3. USUWANIE WYDARZEŃ
  const handleDeleteEvent = async () => {
    if (!window.confirm("Czy na pewno chcesz usunąć to wydarzenie?")) return;
    
    const { error } = await supabase.from('events').delete().eq('id', selectedEvent.id);
    if (error) {
      console.error("Błąd usuwania:", error);
    } else {
      setSelectedEvent(null);
      fetchEvents();
    }
  };

  // 4. OBSŁUGA RSVP (Odpowiedzi Będę / Nie będę / Może)
  const handleRsvp = async (status) => {
    if (!selectedEvent || !session?.user) return;

    // "upsert" zaktualizuje odpowiedź jeśli istnieje, lub doda nową jeśli jej nie ma
    const { error } = await supabase.from('event_rsvps').upsert({
      event_id: selectedEvent.id,
      user_id: session.user.id,
      status: status
    }, { onConflict: 'event_id, user_id' });

    if (error) {
      console.error("Błąd przy głosowaniu RSVP:", error);
    } else {
      fetchEvents(); // Odświeża głosy
      // Podmieniamy otwarty selectedEvent na zaktualizowaną wersję żeby modal pokazał nowy głos
      setSelectedEvent(prev => ({...prev, event_rsvps: [...prev.event_rsvps.filter(r => r.user_id !== session.user.id), {user_id: session.user.id, status}] }));
    }
  };

  // Zliczanie głosów z podpiętej tabeli RSVP
  const rsvpCounts = selectedEvent?.event_rsvps?.reduce((acc, rsvp) => {
    acc[rsvp.status] = (acc[rsvp.status] || 0) + 1;
    return acc;
  }, { yes: 0, no: 0, maybe: 0 }) || { yes: 0, no: 0, maybe: 0 };
  
  const myRsvpStatus = selectedEvent?.event_rsvps?.find(r => r.user_id === session?.user?.id)?.status;
  const isCreator = selectedEvent && session?.user && selectedEvent.created_by === session.user.id;

  // --- Dane do panelu szczegółów dnia ---
  const panelInfo = shownDay
    ? (availability[shownDay] ?? (panelExtraInfo?.day === shownDay ? panelExtraInfo : null))
    : null;
  const panelEvents = shownDay
    ? events.filter((ev) => toKey(ev.start) === shownDay).sort((a, b) => a.start - b.start)
    : [];
  const panelPast = shownDay ? shownDay < todayKey : false;
  const panelCount = panelInfo?.available_count ?? 0;
  const panelMembers = panelInfo?.member_count ?? members.length;
  const panelEveryone = panelCount > 0 && panelCount === panelMembers;
  const panelMajority = !panelEveryone && panelCount > panelMembers / 2;
  const canNames = members.filter((m) => panelInfo?.available_users?.includes(m.id));
  const cantNames = members.filter((m) => !panelInfo?.available_users?.includes(m.id));
  const panelDateLabel = shownDay ? format(parseISO(shownDay), 'EEEE, d MMMM yyyy', { locale: pl }) : '';

  return (
    // Gdy panel dnia jest otwarty, na dużych ekranach cała strona płynnie odsuwa się w lewo (miejsce na panel)
    <div className={`transition-[padding] duration-300 ease-in-out ${panelDay ? 'lg:pr-[400px]' : ''}`}>
    {/* Na stronie kalendarza chowamy globalny napis "PartyPlanner" (z main.jsx), żeby kalendarz
        razem z przyciskami trybu dyspozycyjności mieścił się na ekranie. Reguła znika po wyjściu ze strony. */}
    <style>{'#root > h1 { display: none; }'}</style>
    <div className="max-w-6xl mx-auto p-4 md:p-6 select-none">
      <div className="flex flex-wrap justify-between items-center gap-3 mb-6">
        <div>
          <button onClick={goBackToGroup} className="text-indigo-600 hover:underline mb-2 text-sm font-medium flex items-center cursor-pointer">
            &larr; Wróć do grupy
          </button>
          <h1 className="text-2xl md:text-3xl font-bold text-gray-800">Kalendarz wydarzeń</h1>
        </div>
        <div className="flex flex-wrap gap-2">
          {!availabilityMode && (
            <button
              onClick={startAvailabilityMode}
              className="py-2 px-4 rounded-lg font-medium shadow transition-colors cursor-pointer bg-violet-100 hover:bg-violet-200 text-violet-800">
              🗓️ Podaj dyspozycyjność
            </button>
          )}
          {/* W trybie zaznaczania nie można dodawać wydarzeń */}
          <button
            onClick={openAddModal}
            disabled={availabilityMode}
            title={availabilityMode ? 'Najpierw zatwierdź albo anuluj dyspozycyjność' : undefined}
            className="bg-indigo-600 hover:bg-indigo-700 text-white py-2 px-4 rounded-lg font-medium shadow transition-colors cursor-pointer disabled:bg-gray-300 disabled:text-gray-500 disabled:shadow-none disabled:cursor-not-allowed">
            + Dodaj wydarzenie
          </button>
        </div>
      </div>

      {availabilityError && <p className="text-red-600 mb-3">{availabilityError}</p>}

      <div className="relative">
      {/* Karta trybu dyspozycyjności – na szerokich ekranach pojawia się w wolnym miejscu po lewej
          stronie kalendarza (kalendarz się nie przesuwa) */}
      <div
        aria-hidden={!availabilityMode}
        className={`hidden min-[1680px]:flex flex-col gap-4 absolute right-full top-0 mr-6 w-[240px] p-4 rounded-2xl bg-violet-50 border border-violet-200 shadow-lg text-violet-900 transition-all duration-300 ease-out ${availabilityMode ? 'opacity-100 translate-x-0' : 'opacity-0 translate-x-4 pointer-events-none'}`}>
        <h2 className="font-bold">TRYB DYSPOZYCYJNOŚCI</h2>

        <div className="flex flex-col gap-3 text-sm">
          <div>
            <p><span className="inline-block px-1.5 rounded bg-violet-700 text-white text-xs font-bold mr-1">LPM</span><strong>Zaznaczenie</strong></p>
            <p className="text-violet-800 mt-1">Kliknij/przytrzymaj dzień, żeby zaznaczyć, kiedy możesz.</p>
          </div>
          <div>
            <p><span className="inline-block px-1.5 rounded bg-violet-700 text-white text-xs font-bold mr-1">PPM</span><strong>Odznaczenie</strong></p>
            <p className="text-violet-800 mt-1">Kliknij/przytrzymaj dzień, żeby odznaczyć.</p>
          </div>
        </div>

        <div className="text-sm">
          <h3 className="text-xs font-bold uppercase text-violet-600 mb-2">Legenda</h3>
          <ul className="flex flex-col gap-1.5">
            {[0.2, 0.4, 0.6, 0.8, 1].map((r) => (
              <li key={r} className="flex items-center gap-2">
                <span className="inline-block w-6 h-4 rounded" style={{ backgroundColor: heatColor(r) }} />
                do {r * 100}% grupy
              </li>
            ))}
            <li className="flex items-center gap-2 mt-1">
              <span className="inline-block w-6 h-4 rounded bg-white" style={{ boxShadow: GOLD_BORDER }} />
              ⭐ mogą wszyscy
            </li>
            <li className="flex items-center gap-2">
              <span className="inline-block w-6 text-center font-bold">✓</span>
              Ty możesz
            </li>
          </ul>
        </div>
      </div>

      <div
        onClick={handleCalendarClick}
        onPointerDown={handlePaintStart}
        onPointerMove={handlePaintMove}
        onContextMenu={(e) => { if (availabilityMode) e.preventDefault(); }}
        // "+N więcej" to tylko informacja (bez podświetlenia i klikania) – kliknięcie trafia w dzień i otwiera panel.
        // Kalendarz ma zawsze 700 px – tryb dyspozycyjności nie zmienia jego rozmiaru ani położenia.
        className={`bg-white p-4 md:p-6 rounded-2xl shadow-lg border h-[700px] [&_.rbc-show-more]:pointer-events-none ${availabilityMode ? 'border-violet-400 touch-none' : 'border-gray-200'} ${availabilityBusy ? 'opacity-90' : ''}`}>
        <Calendar
          localizer={localizer}
          events={events}
          date={currentDate}
          onNavigate={setCurrentDate}
          view={currentView}
          onView={setCurrentView}
          // Kliknięcie w wydarzenie otwiera panel jego dnia (szczegóły wydarzenia są dostępne z panelu)
          onSelectEvent={(event) => { if (!availabilityMode) openDayPanel(toKey(event.start)); }}
          dayPropGetter={dayPropGetter}
          eventPropGetter={eventPropGetter}
          components={calendarComponents}
          culture="pl"
          views={[Views.MONTH]}
          messages={{ showMore: (count) => `+${count} więcej` }}
        />
      </div>
      </div>

      {/* Pod kalendarzem: Anuluj / Zatwierdź. Na węższych ekranach (gdy obok kalendarza nie ma miejsca
          na kartę) w tym samym pasku jest też opis trybu i legenda – kalendarz nie jest spychany w dół. */}
      {availabilityMode && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 mt-4 p-3 rounded-xl bg-violet-50 border border-violet-200 text-sm text-violet-900 min-[1680px]:p-0 min-[1680px]:bg-transparent min-[1680px]:border-0">
          <div className="flex flex-col gap-1 min-[1680px]:hidden">
            <p className="font-bold">TRYB DYSPOZYCYJNOŚCI</p>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span><span className="inline-block px-1.5 rounded bg-violet-700 text-white text-xs font-bold mr-1">LPM</span><strong>Zaznaczenie</strong></span>
              <span><span className="inline-block px-1.5 rounded bg-violet-700 text-white text-xs font-bold mr-1">PPM</span><strong>Odznaczenie</strong></span>
              <span className="text-violet-700 text-xs">kliknij/przytrzymaj dzień</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs min-[1680px]:hidden">
            <span className="flex items-center gap-1">
              mniej
              {[0.2, 0.4, 0.6, 0.8, 1].map((r) => (
                <span key={r} title={`do ${r * 100}% grupy`} className="inline-block w-5 h-4 rounded" style={{ backgroundColor: heatColor(r) }} />
              ))}
              więcej osób
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block w-5 h-4 rounded bg-white" style={{ boxShadow: GOLD_BORDER }} /> ⭐ wszyscy
            </span>
            <span><strong>✓</strong> Ty</span>
          </div>

          <div className="flex gap-3 ml-auto">
            <button
              onClick={cancelAvailability}
              disabled={availabilityBusy}
              className="py-2 px-4 rounded-lg font-medium bg-gray-100 hover:bg-gray-200 text-gray-800 cursor-pointer disabled:opacity-50">
              Anuluj
            </button>
            <button
              onClick={confirmAvailability}
              disabled={availabilityBusy}
              className="py-2 px-4 rounded-lg font-medium shadow bg-violet-700 hover:bg-violet-800 text-white cursor-pointer disabled:opacity-50">
              {availabilityBusy ? 'Zapisywanie…' : 'Zatwierdź dyspozycyjność'}
            </button>
          </div>
        </div>
      )}

      {isModalOpen && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-md w-full border border-gray-100">
            <h2 className="text-xl font-bold text-gray-800 mb-4">{editingEventId ? 'Edytuj wydarzenie' : 'Nowe wydarzenie'}</h2>
            <form onSubmit={handleSaveEvent} className="space-y-3">
              <input type="text" name="title" required placeholder="Nazwa wydarzenia" value={formData.title} onChange={handleInputChange} className="w-full border rounded-lg p-2.5 outline-none" />
              <div className="flex gap-3">
                <input type="date" name="date" required value={formData.date} onChange={handleInputChange} className="w-full border rounded-lg p-2.5 outline-none" />
                <input type="time" name="startTime" required value={formData.startTime} onChange={handleInputChange} className="w-full border rounded-lg p-2.5 outline-none" />
              </div>
              <input type="text" name="location" placeholder="Miejsce (np. Pub, Discord)" value={formData.location} onChange={handleInputChange} className="w-full border rounded-lg p-2.5 outline-none" />
              <textarea name="description" placeholder="Dodatkowe informacje..." value={formData.description} onChange={handleInputChange} className="w-full border rounded-lg p-2.5 outline-none h-24"></textarea>
              <div className="flex justify-end gap-3 mt-4">
                <button type="button" onClick={() => setIsModalOpen(false)} className="px-5 py-2 text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg">Anuluj</button>
                <button type="submit" className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer">Zapisz</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {selectedEvent && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full border border-gray-100">
            <h2 className="text-xl font-bold text-gray-800 mb-2">{selectedEvent.title}</h2>
            <div className="bg-indigo-50 text-indigo-800 p-3 rounded-lg mb-4 text-sm">
              <p className="mb-1"><strong>Data:</strong> {format(selectedEvent.start, 'dd.MM.yyyy')}</p>
              <p><strong>Godzina:</strong> {format(selectedEvent.start, 'HH:mm')}</p>
            </div>
            
            {selectedEvent.location && <p className="text-gray-700 mb-2 text-sm"><span className="font-semibold text-gray-900">Miejsce:</span> {selectedEvent.location}</p>}
            {selectedEvent.description && <p className="text-gray-700 text-sm mt-3 p-3 bg-gray-50 rounded-lg"><span className="font-semibold text-gray-900 block mb-1">Opis:</span>{selectedEvent.description}</p>}
            
            {/* SEKCJA RSVP */}
            <div className="mt-4 pt-4 border-t border-gray-200">
              <h3 className="text-sm font-bold text-gray-700 mb-2">Twoja obecność:</h3>
              <div className="flex gap-2 mb-3">
                <button onClick={() => handleRsvp('yes')} className={`flex-1 py-1.5 rounded-md text-sm font-medium transition cursor-pointer ${myRsvpStatus === 'yes' ? 'bg-green-600 text-white' : 'bg-green-100 text-green-700 hover:bg-green-200'}`}>Będę</button>
                <button onClick={() => handleRsvp('no')} className={`flex-1 py-1.5 rounded-md text-sm font-medium transition cursor-pointer ${myRsvpStatus === 'no' ? 'bg-red-600 text-white' : 'bg-red-100 text-red-700 hover:bg-red-200'}`}>Nie będę</button>
                <button onClick={() => handleRsvp('maybe')} className={`flex-1 py-1.5 rounded-md text-sm font-medium transition cursor-pointer ${myRsvpStatus === 'maybe' ? 'bg-yellow-500 text-white' : 'bg-yellow-100 text-yellow-700 hover:bg-yellow-200'}`}>Może</button>
              </div>
              <div className="text-xs text-gray-500 flex justify-between px-1">
                <span>Będą: {rsvpCounts.yes}</span>
                <span>Nie: {rsvpCounts.no}</span>
                <span>Może: {rsvpCounts.maybe}</span>
              </div>
            </div>

            {isCreator && (
              <div className="flex gap-2 mt-4 pt-4 border-t border-gray-100">
                <button onClick={openEditModal} className="flex-1 bg-gray-100 hover:bg-gray-200 text-gray-800 py-2 rounded-lg font-medium cursor-pointer">Edytuj</button>
                <button onClick={handleDeleteEvent} className="flex-1 bg-red-50 hover:bg-red-100 text-red-600 py-2 rounded-lg font-medium cursor-pointer">Usuń</button>
              </div>
            )}
            <button onClick={() => setSelectedEvent(null)} className="mt-3 w-full bg-gray-900 hover:bg-black text-white py-2.5 rounded-lg font-medium cursor-pointer">Zamknij</button>
          </div>
        </div>
      )}
    </div>

    {/* Panel szczegółów dnia – wysuwa się z prawej */}
    <aside
      aria-hidden={!panelDay}
      className={`fixed top-0 right-0 h-full w-full sm:w-[380px] bg-white border-l border-gray-200 shadow-2xl z-40 overflow-y-auto transition-transform duration-300 ease-in-out ${panelDay ? 'translate-x-0' : 'translate-x-full'}`}>
      {shownDay && (
        <div className="p-5 flex flex-col gap-5">
          {/* Nagłówek */}
          <div className="flex items-start justify-between gap-3">
            <div>
              {shownDay === todayKey && <span className="text-xs font-bold uppercase text-indigo-600">Dzisiaj</span>}
              {panelPast && <span className="text-xs font-bold uppercase text-gray-400">Miniony dzień</span>}
              <h2 className="text-xl font-bold text-gray-800 first-letter:uppercase">{panelDateLabel}</h2>
            </div>
            <button
              onClick={closeDayPanel}
              aria-label="Zamknij"
              className="shrink-0 w-9 h-9 flex items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 hover:text-gray-800 text-xl cursor-pointer">
              ✕
            </button>
          </div>

          {/* Wydarzenia */}
          <section>
            <h3 className="text-sm font-bold uppercase text-gray-500 mb-2">Wydarzenia</h3>
            {panelEvents.length === 0 ? (
              <p className="text-sm text-gray-500">Brak wydarzeń tego dnia.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {panelEvents.map((ev) => {
                  const yes = ev.event_rsvps?.filter((r) => r.status === 'yes').length ?? 0;
                  const maybe = ev.event_rsvps?.filter((r) => r.status === 'maybe').length ?? 0;
                  const no = ev.event_rsvps?.filter((r) => r.status === 'no').length ?? 0;
                  const my = ev.event_rsvps?.find((r) => r.user_id === myId)?.status;
                  const myLabel = { yes: 'Będziesz', no: 'Nie będziesz', maybe: 'Może' }[my];
                  return (
                    <li key={ev.id}>
                      <button
                        onClick={() => setSelectedEvent(ev)}
                        className="w-full text-left p-3 rounded-xl border border-indigo-100 bg-indigo-50 hover:bg-indigo-100 transition cursor-pointer">
                        <div className="flex justify-between gap-2">
                          <span className="font-semibold text-indigo-900">{ev.title}</span>
                          <span className="text-sm text-indigo-700">{format(ev.start, 'HH:mm')}</span>
                        </div>
                        {ev.location && <p className="text-xs text-gray-600 mt-1">📍 {ev.location}</p>}
                        <p className="text-xs text-gray-600 mt-1">Będą: {yes} · Może: {maybe} · Nie: {no}</p>
                        <p className="text-xs mt-1 font-medium text-gray-700">{myLabel ? `Ty: ${myLabel}` : 'Nie odpowiedziałeś(-aś) jeszcze'}</p>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {!panelPast && (
              <button
                onClick={() => openAddModalForDay(shownDay)}
                className="mt-3 w-full py-2 rounded-lg border border-indigo-300 text-indigo-700 hover:bg-indigo-50 font-medium text-sm cursor-pointer">
                + Zaplanuj wydarzenie tego dnia
              </button>
            )}
          </section>

          {/* Dyspozycyjność */}
          <section>
            <h3 className="text-sm font-bold uppercase text-gray-500 mb-2">Dyspozycyjność</h3>
            {!panelInfo ? (
              <p className="text-sm text-gray-500">Brak danych o dyspozycyjności dla tego dnia.</p>
            ) : (
              <>
                <div className="flex items-baseline justify-between">
                  <span className="text-2xl font-bold text-violet-800">{panelCount}/{panelMembers}</span>
                  <span className="text-sm font-medium text-violet-700">
                    {panelEveryone ? '⭐ Wszyscy mogą' : panelMajority ? 'Większość może' : panelCount === 0 ? 'Nikt nie zaznaczył' : 'Mniejszość może'}
                  </span>
                </div>
                <div className="h-2 rounded-full bg-violet-100 mt-1 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-violet-600 transition-all duration-300"
                    style={{ width: `${panelMembers ? (panelCount / panelMembers) * 100 : 0}%` }}
                  />
                </div>

                {members.length > 0 && (
                  <div className="mt-3 flex flex-col gap-2 text-sm">
                    <div>
                      <p className="text-gray-500 mb-1">Mogą ({canNames.length}):</p>
                      <div className="flex flex-wrap gap-1">
                        {canNames.length === 0 && <span className="text-gray-400">nikt</span>}
                        {canNames.map((m) => (
                          <span key={m.id} className="px-2 py-0.5 rounded-full bg-violet-100 text-violet-800">
                            {m.name}{m.id === myId ? ' (Ty)' : ''}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div>
                      <p className="text-gray-500 mb-1">Nie zaznaczyli ({cantNames.length}):</p>
                      <div className="flex flex-wrap gap-1">
                        {cantNames.length === 0 && <span className="text-gray-400">wszyscy zaznaczyli</span>}
                        {cantNames.map((m) => (
                          <span key={m.id} className="px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">
                            {m.name}{m.id === myId ? ' (Ty)' : ''}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
            {!panelPast && (
              <button
                onClick={startAvailabilityMode}
                className="mt-3 w-full py-2 rounded-lg bg-violet-100 hover:bg-violet-200 text-violet-800 font-medium text-sm cursor-pointer">
                🗓️ Podaj dyspozycyjność
              </button>
            )}
          </section>
        </div>
      )}
    </aside>
    </div>
  );
}