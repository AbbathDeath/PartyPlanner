import {Link, useParams } from 'react-router'
import { useState, useEffect } from 'react'
import { fetchGroup, fetchProfiles } from '../Context/groupsApi'
import {
    allocateBalancesToExpenses,
    createExpense,
    fetchExpenses,
    fetchGroupBalances,
    uploadExpenseReceipt,
    removeExpenseReceipt,
    getReceiptUrl
} from '../Context/expensesApi'
import { UserAuth } from '../Context/AuthContext'


const formatPLN = (grosze) =>
    (grosze / 100).toLocaleString('pl-PL', {style: 'currency', currency: 'PLN'})

const EXPENSE_ERRORS = {
    invalid_weight: "Każdy zaznaczony uczestnik musi mieć kwotę większą od zera.",
    participants_required: "Zaznacz co najmniej jednego uczestnika.",
    invalid_expense_data: "Sprawdź tytuł i kwotę wydatku.",
    not_a_group_member: "Nie jesteś członkiem tej grupy.",
    payer_not_in_group: "Osoba płacąca nie należy do grupy.",
    participant_not_in_group: "Jeden z uczestników nie należy do grupy."
}

const RECEIPT_ERRORS = {
    invalid_file_type: "Dozwolone formaty: JPG, PNG, WebP.",
    file_too_large: "Zdjęcie może mieć maksymalnie 5 MB.",
    not_expense_editor: "Tylko autor lub osoba płacąca może dodać zdjęcie.",
    receipt_archived: "Paragon został zarchiwizowany.",
    receipt_file_not_found: "Nie udało się wgrać pliku, spróbuj ponownie.",
    expense_already_settled: "Ten wydatek jest już w pełni rozliczony."
}

const expensesToGrosze = (expense) => ({
                    ...expense,
                    amount: Math.round(Number(expense.amount) * 100)
                })

const buildExpenseStatuses = (expenses, allocations) => expenses.reduce((statuses, expense) => {
    const shares = Object.entries(expense.splits || {})
        .filter(([userId]) => userId !== expense.paid_by)
        .reduce((total, [, amount]) => total + Math.round(Number(amount) * 100), 0)
    const remaining = allocations
        .filter((allocation) => allocation.expense_id === expense.id)
        .reduce((total, allocation) => total + Math.round(Number(allocation.amount) * 100), 0)

    statuses[expense.id] = { total: shares, remaining }
    return statuses
}, {})

const ExpensesPage = () => {

    const { id } = useParams() 
    const { session } = UserAuth()
    const [showForm, setShowForm] = useState(false)
    const [expenseTitle, setExpenseTitle] = useState("")
    const [expenseAmount, setExpenseAmount] = useState("")
    const [expensePaidBy, setExpensePaidBy] = useState("")
    const [selectedMembers, setSelectedMembers] = useState([])
    const [splitMode, setSplitMode] = useState("equal")
    const [manualSplit, setManualSplit] = useState({})
    const [error, setError] = useState("")
    const [orders, setOrders] = useState([])
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState("")
    const [members, setMembers] = useState([])
    const [saving, setSaving] = useState(false)
    const [expenseStatuses, setExpenseStatuses] = useState({})
    const [statusLoaded, setStatusLoaded] = useState(false)
    const [statusError, setStatusError] = useState("")
    const [selectedExpense, setSelectedExpense] = useState(null)
    const [receiptUrl, setReceiptUrl] = useState(null)
    const [uploading, setUploading] = useState(false)
    const [receiptError, setReceiptError] = useState('')
    
    const toggleMember = (memberId) => {
        if (selectedMembers.includes(memberId)) {
            setSelectedMembers(selectedMembers.filter((o) => o !== memberId))
        } else {
            setSelectedMembers([...selectedMembers, memberId])
        }
    }

    useEffect(() => {
        const load = async () => {
            try {
                const group = await fetchGroup(id)
                if (!group) {
                    setLoadError("Grupa nie istnieje albo nie jesteś jej członkiem")
                    return
                }
                const profiles = await fetchProfiles(group.members)
                setMembers(profiles)
                setSelectedMembers(profiles.map((profile) => profile.id))
                
                const expenses = await fetchExpenses(id)
                setOrders(expenses.map(expensesToGrosze))
                try {
                    const balances = await fetchGroupBalances(id)
                    const allocations = allocateBalancesToExpenses(expenses, balances || [])
                    setExpenseStatuses(buildExpenseStatuses(expenses, allocations))
                    setStatusLoaded(true)
                } catch (err) {
                    console.error("Nie udało się pobrać statusów rozliczenia:", err)
                    setStatusError("Nie udało się pobrać statusów rozliczenia.")
                }
            } catch (err) {
                console.error(err)
                setLoadError("Nie udało się pobrać danych grupy")
            } finally {
                setLoading(false)
            }
        }
        load()
    }, [id])

    useEffect(() => {
        let cancelled = false
        setReceiptUrl(null)
        setReceiptError('')
        if (!selectedExpense?.receipt_path) return

        getReceiptUrl(selectedExpense.receipt_path)
            .then((url) => { if (!cancelled) setReceiptUrl(url) })
            .catch(() => { if (!cancelled) setReceiptError("Nie udało się wczytać zdjęcia.") })

            return () => { cancelled = true }
    }, [selectedExpense?.receipt_path])

    const totalGrosze = Math.round(Number(expenseAmount) * 100)
    const base = selectedMembers.length > 0 ? Math.floor(totalGrosze / selectedMembers.length) : 0
    const remainder = selectedMembers.length > 0? totalGrosze % selectedMembers.length : 0

    const shareOf = (memberId) => {
        if (!selectedMembers.includes(memberId)) return 0
        if (splitMode === "manual") {
            return Math.round(Number(manualSplit[memberId] || 0) * 100)
        }
        const index = selectedMembers.indexOf(memberId)
        if (index === -1) return 0
        return index < remainder ? base + 1: base
    }

    const memberName = (memberId) => {
        const member = members.find((profile) => profile.id === memberId)
        if (!member) {
            return "—"
        }
        return member.display_name || member.email
    }

    const sharesSum = selectedMembers.reduce((sum, memberId) => sum + shareOf(memberId), 0)

    const updateMemberShare = (memberId, value) => {
        setManualSplit({...manualSplit, [memberId]: value})
    }

    const showShare = (share) => {
        if (!selectedMembers.includes(share.id)) {
            return <span className="text-gray-600"> - </span>
        }

        if (splitMode === "equal") {
            return <span> {formatPLN(shareOf(share.id))} </span>
        }
        return (
            <input
            type="number"
            step="0.01"
            min="0"
            value={manualSplit[share.id] || ""}
            onChange={(e) => updateMemberShare(share.id, e.target.value)}
            className="w-24 p-1 border rounded text-right"
            />
        )
    }

    const handleAddOrder = async (e) => {
        e.preventDefault()
        setError("")

        if (!expenseTitle.trim()) {
            setError("Podaj tytuł wydatku")
            return
        }

        if (totalGrosze <= 0) {
            setError("Kwota musi być większa od zera")
            return
        }

        if(!expensePaidBy) {
            setError("Wybierz, kto płacił")
            return
        }

        if(selectedMembers.length === 0) {
            setError("Zaznacz co najmniej jednego uczestnika")
            return
        }

        if (splitMode === "manual" && selectedMembers.some((memberId) => shareOf(memberId) <= 0)) {
            setError("Każdy zaznaczony uczestnik musi mieć kwotę większą od zera. Odznacz osoby, które nic nie płacą." )
            return
        }

        if (sharesSum !== totalGrosze) {
            setError("Podzielona kwota musi być równa kwocie wydatku")
            return
        }

        const weights = splitMode === "manual" ? selectedMembers.map((memberId) => shareOf(memberId) / 100) : null 

        setSaving(true)
        try{
           await createExpense ({groupId: id, title: expenseTitle, amount: totalGrosze / 100, paidBy: expensePaidBy, participants: selectedMembers, weights: weights})
        } catch(err) {
            console.error(err)
            setError(EXPENSE_ERRORS[err.message] ||  "Nie udało się zapisać wydatku. Spróbuj ponownie.")
            setSaving(false)
            return
        } finally {
            setSaving(false)
        }

        setExpenseTitle("")
        setExpenseAmount("")
        setExpensePaidBy("")
        setSplitMode("equal")
        setManualSplit({})
        setSelectedMembers(members.map((member) => member.id))
        setShowForm(false)
        setStatusLoaded(false)
        setStatusError("")

        let updatedExpenses;
        try {
            updatedExpenses = await fetchExpenses(id)
            setOrders(updatedExpenses.map(expensesToGrosze))
        } catch (err) {
            console.error("Wydatek zapisano, ale nie udało się odświeżyć listy:", err)
            setStatusError("Wydatek został zapisany, ale nie udało się odświeżyć listy.")
            return
        }

        try {
            const balances = await fetchGroupBalances(id)
            const allocations = allocateBalancesToExpenses(updatedExpenses, balances || [])
            setExpenseStatuses(buildExpenseStatuses(updatedExpenses, allocations))
            setStatusLoaded(true)
        } catch (err) {
            console.error("Wydatek zapisano, ale nie udało się odświeżyć statusów:", err)
            setStatusError("Wydatek zapisano, ale nie udało się pobrać statusów rozliczenia.")
        }
    }

        const syncExpenses = async () => {
        const updated = await fetchExpenses(id)
        setOrders(updated.map(expensesToGrosze))
        setSelectedExpense((prev) => {
            if (!prev) return null
            const fresh = updated.find((e) => e.id === prev.id)
            return fresh ? expensesToGrosze(fresh) : null
        })
    }

    const handleReceiptChange = async (e) => {
        const file = e.target.files[0]
        e.target.value = ""
        if (!file) return
        setReceiptError("")
        setUploading(true)
        try {
            await uploadExpenseReceipt({ groupId: id, expenseId: selectedExpense.id, file })
            await syncExpenses()
        } catch (err) {
            console.error(err)
            setReceiptError(RECEIPT_ERRORS[err.message] || "Nie udało się wgrać zdjęcia.")
        } finally {
            setUploading(false)
        }
    }

    const handleReceiptRemove = async () => {
        setReceiptError("")
        setUploading(true)
        try {
            await removeExpenseReceipt(selectedExpense.id)
            await syncExpenses()
        } catch (err) {
            console.error(err)
            setReceiptError(RECEIPT_ERRORS[err.message] || "Nie udało się usunąć zdjęcia.")
        } finally {
            setUploading(false)
        }
    }

    const canEditReceipt = selectedExpense
        && (session?.user?.id === selectedExpense.created_by || session?.user?.id === selectedExpense.paid_by)

    if (loading) {
        return <p className="text-center pt-24">Ładowanie...</p>
    }

    if (loadError) {
        return (
            <div className="max-w-md mx-auto pt-24">
                <div className="border rounded-lg shadow-md p-6">
                <p className="text-red-600">{loadError}</p>
                <Link 
                    to="/dashboard" 
                    className="text-green-600 underline hover:text-green-800 block mt-4">
                 ← Wróć do panelu
                </Link>
                </div>
            </div>
        )
    }
  return (
    <div className="max-w-md mx-auto pt-24">
      <div className="border rounded-lg shadow-md p-6">
        <div className="mt-4 flex items-center justify-between gap-3">
          <Link to={`/groups/${id}`}className="text-green-600 underline hover:text-green-800">
                    ← Wróć do grupy
                </Link>
          <Link
            to={`/groups/${id}/balances`}
            className="inline-flex shrink-0 items-center rounded-full border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-800 shadow-sm transition hover:bg-emerald-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2"
          >
            Bilans
          </Link>
        </div>
        <h1 className="text-2xl font-bold mt-4">Wydatki</h1>
        {statusError && <p className="mt-3 text-sm text-amber-800" role="status">{statusError}</p>}
        {orders.length === 0 && (
            <p className="text-gray-600 mt-4">Brak wydatków. Dodaj pierwszy poniżej.</p>
        )}
        <ul className="flex flex-col gap-3 mt-4">
            {orders.map((order) => {
                const status = expenseStatuses[order.id] || { total: 0, remaining: 0 }
                const isSettled = statusLoaded && status.remaining === 0
                const isPartiallySettled = !isSettled && status.remaining < status.total
                return (
                <li key={order.id}
                    onClick={() => setSelectedExpense(order)}
                    // onClick={() => setSelectedExpense({ ...order, receipt_path: "https://picsum.photos/400/300" })}
                     className="flex items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white p-3 cursor-pointer hover:bg-gray-50">
                    <div>
                        <div className="font-medium">{order.title}</div>
                        <div className="text-sm text-gray-600">
                            zapłacił(a): {memberName(order.paid_by)}
                        </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                        <span className="font-semibold">{formatPLN(order.amount)}</span>
                        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-semibold ${
                            !statusLoaded
                                ? "bg-gray-100 text-gray-700"
                                : isSettled
                                ? "bg-emerald-100 text-emerald-800"
                                : isPartiallySettled
                                    ? "bg-amber-100 text-amber-800"
                                    : "bg-gray-100 text-gray-700"
                        }`}>
                            {!statusLoaded ? "Status niedostępny" : isSettled ? "✓ Rozliczone" : isPartiallySettled ? "Częściowo rozliczone" : "Do rozliczenia"}
                        </span>
                    </div>
                </li>
                )
            })}
        </ul>

        {selectedExpense && (
            <div className="border rounded-lg p-4 mt-4">
                <div className="font-bold text-lg">{selectedExpense.title}</div>
                <div>{formatPLN(selectedExpense.amount)}</div>
                <div className="text-sm text-gray-600">zapłacił(a): {memberName(selectedExpense.paid_by)}</div>
                <div className="text-sm text-gray-600 mt-3">Udział:</div>
                <ul className="flex flex-col gap-1 mt-1">
                    {Object.entries(selectedExpense.splits).map(([userId, amount]) => (
                        <li key={userId} className="flex justify-between text-sm">
                            <span>{memberName(userId)}</span>
                            <span>{formatPLN(Math.round(Number(amount) * 100))}</span>
                        </li>
                    ))}
                </ul>
                <div className="mt-4">
    <div className="text-sm text-gray-600 mb-2">Zdjęcie paragonu:</div>

    {selectedExpense.receipt_archived_at ? (
        <p className="text-gray-600 text-sm">Paragon zarchiwizowany (wydatek w pełni rozliczony)</p>
    ) : selectedExpense.receipt_path ? (
        receiptUrl && <img src={receiptUrl} alt="Paragon" className="w-full rounded-lg border" />
    ) : (
        <p className="text-gray-600 text-sm">Brak zdjęcia paragonu</p>
    )}

    {receiptError && <p className="text-red-600 text-sm mt-2">{receiptError}</p>}

    {canEditReceipt && !selectedExpense.receipt_archived_at && (
        selectedExpense.receipt_path ? (
            <button
                type="button"
                onClick={handleReceiptRemove}
                disabled={uploading}
                className="mt-3 w-full border border-red-300 text-red-600 py-2 rounded-lg cursor-pointer disabled:opacity-50"
            >
                {uploading ? "Usuwanie..." : "Usuń zdjęcie"}
            </button>
        ) : (
            <label className="mt-3 block w-full text-center border border-gray-400 text-gray-700 py-2 rounded-lg cursor-pointer hover:bg-gray-50">
                {uploading ? "Wgrywanie..." : "Dodaj zdjęcie"}
                <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleReceiptChange}
                    disabled={uploading}
                    className="hidden"
                />
            </label>
        )
    )}
</div>
                <button
                    type="button"
                    onClick={() => setSelectedExpense(null)}
                    className="mt-4 w-full border border-gray-400 text-gray-700 py-2 rounded-lg hover:bg-gray-50 cursor-pointer"
                >Zamknij
                </button>
            </div>
        )}

        <button onClick = {() => setShowForm(!showForm)} className="mt-4 w-full bg-green-600 text-white py-2 px-4 rounded-lg hover:bg-green-700 cursor-pointer" >
            {showForm ? "Anuluj" : "Dodaj wydatek"}
        </button>

        {showForm && (
            <form onSubmit={handleAddOrder} className="border rounded-lg p-4 mt-4">
                <h3 className="font-bold">Dodaj wydatek</h3>
                <label className="block text-sm text-gray-600 mt-3">Tytuł</label>
                <input
                        value={expenseTitle}
                        onChange={(e) => setExpenseTitle(e.target.value)}
                        className='p-3 mt-1 border rounded w-full'
                        type='text'
                        placeholder="np. Piwo">
                </input>

                <div className="grid grid-cols-2 gap-3">
                    <div>
                        <label className="block text-sm text-gray-600 mt-3">Kwota (zł)</label>
                        <input
                            value={expenseAmount}
                            onChange={(e) => setExpenseAmount(e.target.value)}
                            className='p-3 mt-1 border rounded w-full'
                            type="number"
                            step="0.01"
                            min="0">
                        </input>
                    </div>

                    <div>
                        <label className="block text-sm text-gray-600 mt-3">Kto płacił</label>
                        <select 
                            className="p-3 mt-1 w-full border rounded"
                            value={expensePaidBy}
                            onChange={(e) => setExpensePaidBy(e.target.value)}
                        >
                            <option value="">Wybierz płacącego</option>
                            {members.map((item) => (
                                <option key={item.id} value={item.id}>
                                    {memberName(item.id)}
                                </option>
                        ))}
                    </select>
                    </div>
                </div>
                <div className='flex gap-2 mt-3'>
                    <button
                        type="button"
                        onClick={() => setSplitMode("equal")}
                        className={splitMode === "equal" ? "bg-green-600 text-white px-3 py-1 rounded" : "border px-3 py-1 rounded"}
                    >
                        Równo
                    </button>  

                    <button
                        type="button"
                        onClick={() => setSplitMode("manual")}
                        className={splitMode === "manual" ? "bg-green-600 text-white px-3 py-1 rounded" : "border px-3 py-1 rounded"}
                    >
                        Ręcznie
                    </button>  
                </div>

                <label className="block text-sm text-gray-600 mt-3">Uczestnicy</label>
                <div>
                    {members.map((item) => (
                        <div key={item.id} className="flex justify-between items-center py-1">
                            <label className="flex items-center gap-2">
                            <input 
                                type = "checkbox"
                                checked = {selectedMembers.includes(item.id)}
                                onChange = {() => toggleMember(item.id)}
                                />
                                {memberName(item.id)}
                            </label>
                            {showShare(item)}
                        </div>
                    ))}
                    <p className="text-sm text-gray-600 mt-2">
                        Podzielono: {formatPLN(sharesSum)} z {formatPLN(totalGrosze)}
                    </p>
                </div>
                {error && <p className="text-red-600 text-sm mt-2">{error}</p>}
                <button
                    type="submit"
                    className="mt-4 w-full bg-green-600 text-white py-2 px-4 rounded-lg hover:bg-green-700 cursor-pointer "
                    disabled={saving}
                >
                    {saving ? "Zapisywanie..." : "Dodaj"}.
                </button>
            </form>
        )}

      </div>
    </div>
  )
}

export default ExpensesPage