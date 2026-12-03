"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ProductSelect } from "@/components/ProductSelect";
import { fetchApi } from "@/lib/api";
import { getCurrentUser } from "@/lib/currentUser";
import { CountHistory, CountRecord, CountStatus, countErrorMessage, countStatusLabel, moneyText, quantityText, signedQuantity } from "@/lib/counts";
import { errorMessage } from "@/lib/errors";
import { notifySuccess } from "@/lib/notifications";
import { refreshNotificationBell } from "@/lib/notificationEvents";
import { readSectionSnapshot, writeSectionSnapshot } from "@/lib/sectionSnapshot";
import { warehouseOnlyMode } from "@/lib/warehouseMode";
import { TopNavSearchPortal } from "@/lib/topNavSearchPortal";
import ReceiveStockPanel from "@/components/ReceiveStockPanel";
import { useConfirmAction } from "@/components/ConfirmationProvider";

type Warehouse = { id: string; name: string };
type Product = { id: string; name_ar: string; sku: string; barcode: string | null; base_unit: string; cost: number | null; units: { barcode: string | null; conversion_factor: number }[] };
type Balance = { product_id: string; warehouse_id: string; warehouse_name?: string; current_stock: number };
type DraftLine = { product: Product; expected: number; observed: number; reason: string };
type Suggestion = { product_id: string; product_name: string; sku: string; last_counted_at: string | null; recent_variances: number };
type Pending = { fingerprint: string; requestId: string };
const validQuantity = (value: string) => /^(?:\d+|\d*\.\d{1,2})$/.test(value.trim()) && Number.isFinite(Number(value)) && Number(value) >= 0;

function Metric({ label, value, hint }: { label: string; value: string; hint: string }) {
  return <div className="app-panel p-5"><p className="app-muted text-xs font-semibold">{label}</p><p className="mt-3 text-3xl font-bold tabular-nums" dir="auto">{value}</p><p className="app-muted mt-2 text-xs">{hint}</p></div>;
}

function csvCell(value: unknown): string {
  const text = String(value ?? "").replace(/\r|\n/g, " ");
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

export default function StockOperationsPage() {
  const snapshot = () => readSectionSnapshot<{ warehouses: Warehouse[]; balances: Balance[] }>("stock-operations");
  const [warehouses, setWarehouses] = useState<Warehouse[]>(() => snapshot()?.warehouses || []);
  const [balances, setBalances] = useState<Balance[]>(() => snapshot()?.balances || []);
  const [loading, setLoading] = useState(() => !snapshot());
  const [countFeatureReady, setCountFeatureReady] = useState(false);
  const [checkingCountFeature, setCheckingCountFeature] = useState(true);
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const confirmAction = useConfirmAction();
  const [search, setSearch] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [warehouseId, setWarehouseId] = useState("");
  const [observed, setObserved] = useState("");
  const [reason, setReason] = useState("");
  const [draft, setDraft] = useState<DraftLine[]>([]);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [history, setHistory] = useState<CountHistory>({ items: [], total: 0 });
  const [historyFilter, setHistoryFilter] = useState<CountStatus | "ALL">("ALL");
  const [submitting, setSubmitting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [showReceiveModal, setShowReceiveModal] = useState(false);
  const [targetId, setTargetId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [transferBusy, setTransferBusy] = useState(false);
  const [editingCount, setEditingCount] = useState<CountRecord | null>(null);
  const [editObserved, setEditObserved] = useState("");
  const [editReason, setEditReason] = useState("");
  const [editError, setEditError] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [deletingCountId, setDeletingCountId] = useState<string | null>(null);
  const pendingSession = useRef<Pending | null>(null);
  const pendingTransfer = useRef<Pending | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const editTrigger = useRef<HTMLButtonElement>(null);

  const sourceId = warehouses.length === 1 ? warehouses[0].id : warehouseId;
  const productBalances = balances.filter(row => row.product_id === selectedProduct?.id);
  const inactiveStock = productBalances.filter(row => !warehouses.some(warehouse => warehouse.id === row.warehouse_id))
    .reduce((sum, row) => sum + Number(row.current_stock), 0);
  const current = Number(productBalances.find(row => row.warehouse_id === sourceId)?.current_stock || 0);
  const validObserved = validQuantity(observed);
  const difference = validObserved ? Number(observed) - current : null;
  const reasonNeeded = difference !== null && difference !== 0;
  const draftDifference = draft.filter(line => line.observed !== line.expected).length;
  const stockProductCount = new Set(balances.filter(row => Number(row.current_stock) > 0).map(row => row.product_id)).size;
  const targetStock = Number(balances.find(row => row.product_id === selectedProduct?.id && row.warehouse_id === targetId)?.current_stock || 0);

  const refreshData = async () => {
    const [warehouseRows, balanceRows] = await Promise.all([
      fetchApi("/inventory/warehouses") as Promise<Warehouse[]>,
      fetchApi("/inventory/balances") as Promise<Balance[]>,
    ]);
    setWarehouses(warehouseRows); setBalances(balanceRows);
    writeSectionSnapshot("stock-operations", { warehouses: warehouseRows, balances: balanceRows });
  };
  const refreshLists = async () => {
    const params = new URLSearchParams({ limit: "10" });
    if (historyFilter !== "ALL") params.set("status", historyFilter);
    const [nextSuggestions, nextHistory] = await Promise.all([
      fetchApi("/inventory/counts/suggestions") as Promise<Suggestion[]>,
      fetchApi(`/inventory/counts/history?${params}`) as Promise<CountHistory>,
    ]);
    setSuggestions(nextSuggestions); setHistory(nextHistory);
  };

  const loadHistory = async (nextFilter: CountStatus | "ALL", offset = 0) => {
    const params = new URLSearchParams({ limit: "10", offset: String(offset) });
    if (nextFilter !== "ALL") params.set("status", nextFilter);
    const page = await fetchApi(`/inventory/counts/history?${params}`, { silentErrors: true }) as CountHistory;
    setHistory(previous => offset ? { total: page.total, items: [...previous.items, ...page.items] } : page);
  };

  useEffect(() => {
    getCurrentUser().then(user => { setIsAdmin(user.role === "ADMIN"); setCurrentUserId(user.id); }).catch(() => { setIsAdmin(null); setCurrentUserId(null); });
    Promise.all([
      fetchApi("/inventory/warehouses") as Promise<Warehouse[]>,
      fetchApi("/inventory/balances") as Promise<Balance[]>,
    ]).then(([warehouseRows, balanceRows]) => {
      setWarehouses(warehouseRows); setBalances(balanceRows);
      writeSectionSnapshot("stock-operations", { warehouses: warehouseRows, balances: balanceRows });
    })
      .catch(err => setError(errorMessage(err, "تعذر تحميل أرصدة المخزون")))
      .finally(() => setLoading(false));
    Promise.all([
      fetchApi("/inventory/counts/suggestions", { silentErrors: true }) as Promise<Suggestion[]>,
      fetchApi("/inventory/counts/history?limit=10", { silentErrors: true }) as Promise<CountHistory>,
    ]).then(([nextSuggestions, nextHistory]) => {
      setSuggestions(nextSuggestions); setHistory(nextHistory); setCountFeatureReady(true);
    }).catch(() => setCountFeatureReady(false)).finally(() => setCheckingCountFeature(false));
  }, []);

  useEffect(() => {
    if (!search.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetchApi(`/products?is_bundle=false&search=${encodeURIComponent(search.trim())}&limit=30`, { silentErrors: true, signal: controller.signal })
        .then(page => { if (!controller.signal.aborted) setProducts(page.data || []); })
        .catch(() => { if (!controller.signal.aborted) setProducts([]); });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [search]);

  const chooseProduct = (product: Product) => {
    setSelectedProduct(product); setObserved(""); setReason(""); setError("");
  };

  const scanSearch = async () => {
    const code = search.trim();
    if (!code) return;
    try {
      const page = await fetchApi(`/products?is_bundle=false&search=${encodeURIComponent(code)}&limit=30`, { silentErrors: true });
      if (searchRef.current?.value.trim() !== code) return;
      const results = page.data as Product[];
      const exact = results.filter(product =>
        product.sku.toLowerCase() === code.toLowerCase() || product.barcode === code ||
        product.units?.some(unit => unit.barcode === code));
      setProducts(results);
      const found = exact.length === 1 ? exact[0] : exact.length === 0 && results.length === 1 ? results[0] : null;
      if (found) chooseProduct(found);
      else setError(results.length ? "اختر المنتج من نتائج البحث." : "لا توجد منتجات مطابقة.");
    } catch (err) { setError(errorMessage(err, "تعذر البحث عن المنتج")); }
  };

  const selectSuggested = async (item: Suggestion) => {
    try {
      const page = await fetchApi(`/products?is_bundle=false&search=${encodeURIComponent(item.sku)}&limit=10`, { silentErrors: true });
      const product = (page.data as Product[]).find(row => row.id === item.product_id);
      if (!product) { setError("تعذر تحميل المنتج المقترح"); return; }
      setSearch(item.sku); chooseProduct(product); searchRef.current?.focus();
    } catch (err) { setError(errorMessage(err, "تعذر تحميل المنتج المقترح")); }
  };

  const addLine = () => {
    setError(""); setMessage("");
    if (!countFeatureReady) { setError("جلسات الجرد تنتظر تحديث السيرفر وقاعدة البيانات"); return; }
    if (!selectedProduct || !sourceId) { setError("حدد المنتج والمخزن"); return; }
    if (inactiveStock > 0) { setError("رصيد المنتج في مخزن غير نشط؛ صحح المخزن قبل الجرد"); return; }
    if (!validObserved) { setError("أدخل كمية فعلية صحيحة حتى خانتين عشريتين"); return; }
    if (reasonNeeded && reason.trim().length < 3) { setError("اكتب سبب أي فرق جرد من ٣ أحرف على الأقل"); reasonRef.current?.focus(); return; }
    if (draft.some(line => line.product.id === selectedProduct.id)) { setError("المنتج موجود في الجلسة؛ استخدم تعديل لتغيير عدّه"); return; }
    setDraft(previous => [...previous, { product: selectedProduct, expected: current, observed: Number(observed), reason: reasonNeeded ? reason.trim() : "" }]);
    setSelectedProduct(null); setSearch(""); setProducts([]); setObserved(""); setReason("");
    searchRef.current?.focus();
  };

  const editLine = (line: DraftLine) => {
    setDraft(previous => previous.filter(item => item.product.id !== line.product.id));
    setSelectedProduct(line.product); setSearch(line.product.sku);
    setObserved(String(line.observed)); setReason(line.reason); searchRef.current?.focus();
  };

  const sendSession = async () => {
    if (!countFeatureReady || isAdmin === null || !sourceId || !draft.length || submitting) return;
    setSubmitting(true); setError("");
    const lines = draft.map(line => ({ product_id: line.product.id, expected_quantity: line.expected, observed_quantity: line.observed, reason: line.reason || null }));
    const fingerprint = JSON.stringify({ warehouse_id: sourceId, lines });
    if (pendingSession.current?.fingerprint !== fingerprint) pendingSession.current = { fingerprint, requestId: crypto.randomUUID() };
    try {
      const result = await fetchApi("/inventory/count-sessions", {
        method: "POST", body: JSON.stringify({ request_id: pendingSession.current.requestId, warehouse_id: sourceId, lines }),
      }) as { items: { status: string }[] };
      pendingSession.current = null;
      setDraft([]); setConfirming(false);
      setMessage(result.items.some(item => item.status === "PENDING")
        ? "اتسجل الجرد. الأصناف اللي فيها فرق بانتظار موافقة المدير، والرصيد لم يتغير لها."
        : draftDifference ? "تم اعتماد فروق الجرد وتحديث رصيد المنتجات مباشرة." : "اتسجل الجرد من غير فروق.");
      refreshNotificationBell();
      await Promise.all([refreshData(), refreshLists()]);
      notifySuccess(isAdmin ? "تم تسجيل جرد المدير" : "تم إرسال جلسة الجرد");
    } catch (err) { setConfirming(false); setError(countErrorMessage(err, "تعذر إرسال جلسة الجرد")); }
    finally { setSubmitting(false); }
  };

  const transfer = async () => {
    if (!selectedProduct || !sourceId || !targetId || sourceId === targetId || !validQuantity(quantity) || Number(quantity) <= 0) return;
    if (Number(quantity) > current) { setError("الكمية المطلوبة أكبر من رصيد المخزن"); return; }
    const details = { product_id: selectedProduct.id, source_warehouse_id: sourceId, target_warehouse_id: targetId, quantity: Number(quantity) };
    const fingerprint = JSON.stringify(details);
    if (pendingTransfer.current?.fingerprint !== fingerprint) pendingTransfer.current = { fingerprint, requestId: crypto.randomUUID() };
    setTransferBusy(true); setError("");
    try {
      await fetchApi("/inventory/transfers", { method: "POST", body: JSON.stringify({ ...details, request_id: pendingTransfer.current.requestId }) });
      pendingTransfer.current = null; setQuantity(""); await refreshData(); notifySuccess("تم النقل المخزني");
    } catch (err) { setError(errorMessage(err, "تعذر النقل المخزني")); }
    finally { setTransferBusy(false); }
  };

  const exportHistory = async () => {
    setExporting(true); setError("");
    try {
      const rows: CountRecord[] = [];
      let total = 0;
      do {
        const params = new URLSearchParams({ limit: "100", offset: String(rows.length) });
        if (historyFilter !== "ALL") params.set("status", historyFilter);
        const page = await fetchApi(`/inventory/counts/history?${params}`, { silentErrors: true }) as CountHistory;
        total = page.total; rows.push(...page.items);
        if (!page.items.length) break;
      } while (rows.length < total);
      const columns = ["التاريخ", "المنتج", "الكود", "المسجل", "الفعلي", "الفرق", "سعر الشراء", "قيمة الفرق", "السبب", "الحالة", "القائم بالجرد", "المدير", "سبب الرفض"];
      const data = [columns, ...rows.map(row => [row.created_at, row.product_name, row.sku, row.expected_quantity,
        row.observed_quantity, row.difference, row.unit_cost, row.difference_value, row.reason,
        countStatusLabel[row.status], row.counter, row.reviewer, row.rejection_reason])];
      const url = URL.createObjectURL(new Blob(["\uFEFF" + data.map(line => line.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a"); anchor.href = url;
      anchor.download = `inventory-counts-${new Date().toISOString().slice(0, 10)}.csv`; anchor.click(); URL.revokeObjectURL(url);
    } catch (err) { setError(errorMessage(err, "تعذر تصدير الجرد")); }
    finally { setExporting(false); }
  };

  const editingExpected = editingCount?.expected_quantity ?? 0;
  const editValidObserved = validQuantity(editObserved);
  const editDifference = editingCount && editValidObserved ? Number(editObserved) - editingExpected : null;
  const editReasonNeeded = editDifference !== null && editDifference !== 0;

  const openEditCount = (item: CountRecord, trigger: HTMLButtonElement) => {
    const balance = balances.find(row => row.product_id === item.product_id && row.warehouse_id === item.warehouse_id);
    editTrigger.current = trigger;
    setEditingCount({ ...item, expected_quantity: Number(balance?.current_stock ?? 0) });
    setEditObserved(String(item.observed_quantity));
    setEditReason(item.reason || "");
    setEditError("");
  };

  const closeEditCount = (restoreTrigger = true) => {
    setEditingCount(null);
    requestAnimationFrame(() => {
      const trigger = editTrigger.current;
      if (restoreTrigger && trigger?.isConnected) trigger.focus();
      else searchRef.current?.focus();
    });
  };

  const handleEditKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !editBusy) {
      closeEditCount();
    }
    if (event.key !== "Tab") return;
    const controls = event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, textarea:enabled");
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  const saveEditCount = async () => {
    if (!editingCount || editBusy) return;
    setEditError("");
    if (!editValidObserved) {
      setEditError("أدخل كمية فعلية صحيحة حتى خانتين عشريتين");
      return;
    }
    if (editReasonNeeded && editReason.trim().length < 3) {
      setEditError("اكتب سبب فرق الجرد من ٣ أحرف على الأقل");
      return;
    }
    setEditBusy(true);
    try {
      const updated = await fetchApi(`/inventory/counts/${editingCount.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          expected_quantity: editingExpected,
          observed_quantity: Number(editObserved),
          reason: editReasonNeeded ? editReason.trim() : null,
        }),
      }) as CountRecord;
      closeEditCount(false);
      setEditError("");
      refreshNotificationBell();
      notifySuccess(updated.status === "APPROVED" ? "تم تعديل الجرد وتحديث الرصيد" : "تم تعديل الجرد وإعادة إرساله للمدير");
      await Promise.all([refreshData(), refreshLists()]).catch(() => {
        setError("تم حفظ الجرد. تعذر تحديث القائمة، حدّث الصفحة لعرض السجل.");
      });
    } catch (err) {
      const message = countErrorMessage(err, "تعذر تعديل الجرد");
      if (err instanceof Error && err.message.includes("Stock changed after counting")) {
        closeEditCount(false);
        setError(message);
        await refreshData().catch(() => {});
      } else {
        setEditError(message);
      }
    } finally {
      setEditBusy(false);
    }
  };

  const deleteCountItem = async (item: CountRecord) => {
    if (deletingCountId) return;
    const accepted = await confirmAction({
      title: "حذف سجل الجرد؟",
      message: `سيُحذف جرد ${item.product_name} نهائيًا دون تغيير الرصيد.`,
      confirmLabel: "حذف الجرد",
      tone: "danger",
    });
    if (!accepted) return;
    setDeletingCountId(item.id);
    setError("");
    try {
      await fetchApi(`/inventory/counts/${item.id}`, { method: "DELETE" });
      refreshNotificationBell();
      await refreshLists();
      notifySuccess("تم حذف الجرد");
    } catch (err) {
      setError(countErrorMessage(err, "تعذر حذف الجرد"));
    } finally {
      setDeletingCountId(null);
    }
  };

  return <div className="min-h-screen" dir="rtl">

    <main className="app-main space-y-7">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="app-heading">جلسة الجرد</h1>
        <button
          type="button"
          onClick={() => setShowReceiveModal(true)}
          className="flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-bold text-white shadow-lg shadow-primary/25 hover:opacity-90 transition-all"
        >
          <span className="material-symbols-outlined text-base">move_to_inbox</span>
          <span>استلام مخزون</span>
        </button>
      </div>
      {error && <p role="alert" className="stock-ops-warning app-panel p-4 text-sm">{error}</p>}
      {!checkingCountFeature && !countFeatureReady && <p role="status" className="stock-ops-warning app-panel p-4 text-sm">جلسات الجرد وموافقات المدير قيد تفعيل السيرفر وقاعدة البيانات. إدخال جرد جديد متوقف مؤقتًا لحماية الأرصدة.</p>}
      {message && <p role="status" className="app-panel border border-primary/20 p-4 text-sm leading-7">{message}</p>}
      <div className="grid gap-4 sm:grid-cols-3"><Metric label="أصناف لها رصيد" value={loading ? "—" : quantityText(stockProductCount)} hint="في المخزون" /><Metric label="أصناف في الجلسة" value={quantityText(draft.length)} hint="جاهزة للمراجعة" /><Metric label={isAdmin ? "فروق ستُعتمد مباشرة" : "فروق تحتاج المدير"} value={quantityText(draftDifference)} hint={isAdmin ? "يتحدث رصيدها عند تسجيل الجلسة" : "لن يتغير رصيدها قبل موافقته"} /></div>
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        <section className="app-panel min-w-0 space-y-4 p-6">
          <div><h2 className="text-lg font-bold">عدّ منتج</h2></div>
          {warehouses.length > 1 && <div><label className="mb-2 block text-sm" htmlFor="count-warehouse">المخزن</label><select id="count-warehouse" className="app-field" value={sourceId} disabled={draft.length > 0} onChange={event => setWarehouseId(event.target.value)}><option value="">اختر المخزن</option>{warehouses.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></div>}
          {!loading && warehouses.length === 0 && <p role="alert" className="stock-ops-warning text-sm">لا يوجد مخزن نشط للجرد.</p>}
          <TopNavSearchPortal><input ref={searchRef} id="count-product-search" aria-label="بحث منتج الجرد" className="app-search app-search-focus h-10 w-full rounded-full px-4" value={search} onChange={event => { setSearch(event.target.value); setProducts([]); }} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void scanSearch(); } }} placeholder="ابحث بالاسم أو الكود أو الباركود" /></TopNavSearchPortal>
          {search.trim() && products.length > 0 && <div className="max-h-52 overflow-y-auto rounded-xl border border-current/10" aria-label="نتائج البحث">{products.map(product => <button key={product.id} type="button" className="app-table-row block w-full px-4 py-3 text-start text-sm" onClick={() => { chooseProduct(product); setSearch(""); setProducts([]); }}><strong>{product.name_ar}</strong><span className="app-muted ms-2">{product.sku}</span></button>)}</div>}
          {selectedProduct && <p className="text-sm">المنتج: <strong>{selectedProduct.name_ar}</strong></p>}
          {selectedProduct && <div className="app-divider flex flex-wrap items-center justify-between gap-3 border-y border-white/10 py-3 text-sm"><span className="app-muted">الرصيد المسجل</span><strong className="text-lg tabular-nums">{quantityText(current)} {selectedProduct.base_unit}</strong></div>}
          {inactiveStock > 0 && <p role="alert" className="stock-ops-warning text-sm">للمنتج رصيد في مخزن غير نشط. يلزم تصحيح المخزن قبل جرده.</p>}
          <div><label className="mb-2 block text-sm" htmlFor="count-observed">الكمية الفعلية{selectedProduct ? ` · ${selectedProduct.base_unit}` : ""}</label><input id="count-observed" className="app-field" type="number" min="0" step="0.01" value={observed} onChange={event => setObserved(event.target.value)} placeholder="أدخل العدد الفعلي" /></div>
          {selectedProduct && difference !== null && <div className="flex flex-wrap items-center justify-between gap-3 text-sm"><span className="app-muted">فرق الجرد المتوقع</span><strong dir="auto">{signedQuantity(difference)} {selectedProduct.base_unit}</strong></div>}
          {reasonNeeded && <div><label className="mb-2 block text-sm" htmlFor="count-reason">سبب فرق الجرد <span className="text-primary">إجباري</span></label><textarea ref={reasonRef} id="count-reason" className="app-field min-h-24" value={reason} maxLength={500} aria-invalid={reason.trim().length < 3} aria-describedby="count-reason-hint" onChange={event => setReason(event.target.value)} placeholder={isAdmin ? "اكتب سبب الفرق لتوثيق تعديل الرصيد" : "اشرح سبب الفرق ليقدر المدير يراجعه"} /><p id="count-reason-hint" className="app-muted mt-1 text-xs">٣ أحرف على الأقل</p></div>}
          <button type="button" className="app-primary-button w-full" disabled={!countFeatureReady || loading || !selectedProduct || !sourceId || inactiveStock > 0 || !validObserved} onClick={addLine}>إضافة للجلسة</button>
        </section>
        <section className="app-panel min-w-0 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-5"><div><h2 className="text-lg font-bold">مراجعة الجلسة</h2></div></div>
          {draft.length ? <div className="max-h-[35rem] overflow-y-auto">{draft.map(line => <div key={line.product.id} className="app-table-row px-6 py-4"><div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><strong className="block truncate">{line.product.name_ar}</strong><span className="app-muted mt-1 block text-xs">{line.product.sku}</span></div><div className="flex gap-2"><button type="button" className="app-muted text-xs underline" onClick={() => editLine(line)}>تعديل</button><button type="button" className="text-xs text-red-300 underline" onClick={() => setDraft(previous => previous.filter(item => item.product.id !== line.product.id))}>حذف</button></div></div><div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm"><span>مسجل: {quantityText(line.expected)}</span><span>فعلي: {quantityText(line.observed)}</span><strong dir="auto">فرق: {signedQuantity(line.observed - line.expected)}</strong></div>{line.reason && <p className="app-muted mt-2 text-xs leading-6">السبب: {line.reason}</p>}{line.observed !== line.expected && <p className="app-muted mt-1 text-xs">قيمة الفرق بسعر الشراء: {moneyText((line.observed - line.expected) * Number(line.product.cost || 0))}</p>}</div>)}</div>
            : <p className="app-muted px-6 py-16 text-center text-sm">الجلسة فارغة. ابدأ بمنتج واحد، ثم أكمل باقي الأصناف.</p>}
          <div className="border-t border-white/10 px-6 py-5"><button type="button" className="app-primary-button w-full" disabled={!countFeatureReady || isAdmin === null || !draft.length || submitting || !sourceId} onClick={() => setConfirming(true)}>مراجعة وإرسال الجلسة</button></div>
        </section>
      </div>
      <div className="grid items-start gap-6 xl:grid-cols-2">
        <section className="app-panel min-w-0 p-6"><div className="flex items-center justify-between gap-3"><div><h2 className="text-lg font-bold">جرد دوري مقترح</h2></div><span className="material-symbols-outlined text-primary" aria-hidden="true">calendar_month</span></div><div className="mt-4 max-h-72 overflow-y-auto">{suggestions.length ? suggestions.map(item => <button key={item.product_id} type="button" className="app-table-row flex w-full items-center justify-between gap-3 py-3 text-start" onClick={() => void selectSuggested(item)}><span className="min-w-0"><strong className="block truncate text-sm">{item.product_name}</strong><span className="app-muted text-xs">{item.last_counted_at ? `آخر جرد ${new Date(item.last_counted_at).toLocaleDateString("ar-EG", { timeZone: "Africa/Cairo" })}` : "لم يُجرد بعد"}{item.recent_variances >= 2 ? ` · ${item.recent_variances} فروق حديثة` : ""}</span></span><span className="material-symbols-outlined text-primary" aria-hidden="true">arrow_back</span></button>) : <p className="app-muted py-9 text-center text-sm">لا توجد أصناف مستحقة للجرد حاليًا.</p>}</div></section>
        <section className="app-panel min-w-0 p-6"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-bold">سجل الجرد</h2></div><button type="button" className="app-secondary-button !px-4 !py-2" disabled={exporting || !countFeatureReady} onClick={() => void exportHistory()}>{exporting ? "جارٍ التصدير…" : "تصدير CSV"}</button></div><div className="mt-4 w-full sm:w-56"><ProductSelect label="تصفية سجل الجرد" value={historyFilter} placeholder="كل الجرد" filter allowClear={false} disabled={!countFeatureReady} options={[{ value: "ALL", label: "كل الجرد" }, { value: "PENDING", label: "بانتظار المدير" }, { value: "APPROVED", label: "المعتمد" }, { value: "REJECTED", label: "المرفوض" }]} onChange={value => { const next = value as CountStatus | "ALL"; setHistoryFilter(next); void loadHistory(next).catch(err => setError(errorMessage(err, "تعذر تحميل سجل الجرد"))); }} /></div><div className="mt-4 max-h-72 overflow-y-auto">{history.items.length ? history.items.map(item => {
  const canManageCount = (item.status === "PENDING" || item.status === "REJECTED") && (isAdmin === true || item.user_id === currentUserId);
  return <div key={item.id} className="app-table-row py-3"><div className="flex flex-wrap items-center justify-between gap-2"><strong className="text-sm">{item.product_name}</strong><span className="text-xs">{countStatusLabel[item.status]}</span></div><p className="app-muted mt-1 text-xs">{new Date(item.created_at).toLocaleString("ar-EG", { timeZone: "Africa/Cairo" })} · {item.counter} · مسجل {quantityText(item.expected_quantity)} / فعلي {quantityText(item.observed_quantity)}</p><p className="app-muted mt-1 text-xs">فرق {signedQuantity(item.difference)} · {item.difference_value === null ? "قيمة الفرق غير محفوظة" : moneyText(item.difference_value)}</p>{item.reason && <p className="app-muted mt-1 text-xs">السبب: {item.reason}</p>}{item.rejection_reason && <p className="stock-ops-warning mt-1 text-xs">سبب الرفض: {item.rejection_reason}</p>}{item.reviewer && <p className="app-muted mt-1 text-xs">المدير: {item.reviewer}</p>}{canManageCount && <div className="mt-2 flex flex-wrap gap-3"><button type="button" className="text-xs font-semibold text-primary underline" disabled={deletingCountId === item.id} onClick={event => openEditCount(item, event.currentTarget)}>تعديل وإعادة الطلب</button><button type="button" className="text-xs text-red-300 underline" disabled={deletingCountId === item.id} onClick={() => void deleteCountItem(item)}>{deletingCountId === item.id ? "جارٍ الحذف…" : "حذف"}</button></div>}</div>;
}) : <p className="app-muted py-9 text-center text-sm">لا يوجد جرد مسجل بعد.</p>}</div>{history.items.length < history.total && <button type="button" className="app-secondary-button mt-3 w-full" onClick={() => void loadHistory(historyFilter, history.items.length).catch(err => setError(errorMessage(err, "تعذر تحميل المزيد")))}>عرض المزيد</button>}</section>
      </div>
      {!warehouseOnlyMode && warehouses.length > 1 && <section className="app-panel space-y-4 p-6"><h2 className="text-lg font-bold">نقل مخزني</h2><ProductSelect label="المخزن المستلم" value={targetId} onChange={setTargetId} placeholder="اختر المخزن" options={warehouses.filter(row => row.id !== sourceId).map(row => ({ value: row.id, label: row.name }))} /><label htmlFor="transfer-quantity" className="block text-sm">الكمية المنقولة</label><input id="transfer-quantity" className="app-field" type="number" min="0.01" step="0.01" value={quantity} onChange={event => setQuantity(event.target.value)} /><p className="app-muted text-sm">المصدر بعد النقل: {selectedProduct && validQuantity(quantity) ? quantityText(current - Number(quantity)) : "—"} · المستلم بعد النقل: {selectedProduct && validQuantity(quantity) ? quantityText(targetStock + Number(quantity)) : "—"}</p><button type="button" className="app-primary-button" disabled={transferBusy || !selectedProduct || !targetId || !validQuantity(quantity) || Number(quantity) <= 0 || Number(quantity) > current} onClick={() => void transfer()}>تنفيذ النقل</button></section>}
    </main>
    {confirming && createPortal(<div className="motion-overlay fixed inset-0 z-[120] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4" dir="rtl" role="dialog" aria-modal="true" aria-label="تأكيد إرسال جلسة الجرد"><div className="motion-dialog app-panel app-dialog-surface w-full max-w-md space-y-5 p-6"><h2 className="text-lg font-bold">إرسال جلسة الجرد؟</h2><p className="app-muted text-sm leading-7">ستُسجّل {quantityText(draft.length)} أصناف. {draftDifference ? isAdmin ? `${quantityText(draftDifference)} منها بها فروق؛ سيتحدث رصيدها مباشرة بعد التأكيد.` : `${quantityText(draftDifference)} منها بها فروق ستصل للمدير، ولن يتغير رصيدها إلا بعد موافقته.` : "لا توجد فروق، وستُسجّل نتائج العد مباشرة."}</p><div className="flex flex-wrap gap-2"><button type="button" className="app-primary-button" disabled={submitting} onClick={() => void sendSession()}>{submitting ? "جارٍ الإرسال…" : "تأكيد الإرسال"}</button><button type="button" className="app-secondary-button" disabled={submitting} onClick={() => setConfirming(false)}>إلغاء</button></div></div></div>, document.body)}
    {editingCount && createPortal(<div className="motion-overlay fixed inset-0 z-[120] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4" dir="rtl" role="dialog" aria-modal="true" aria-label="تعديل الجرد وإعادة الطلب" onKeyDown={handleEditKeys}>
      <div className="motion-dialog app-panel app-dialog-surface max-h-full w-full max-w-md space-y-5 overflow-y-auto p-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold">تعديل الجرد وإعادة الطلب</h2>
            <p className="app-muted mt-1 text-sm">{editingCount.product_name} · {editingCount.sku}</p>
          </div>
          <button type="button" aria-label="إغلاق" disabled={editBusy} onClick={() => closeEditCount()} className="app-icon-button">
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        {editError && <p role="alert" className="stock-ops-warning text-sm">{editError}</p>}
        <div className="app-divider flex items-center justify-between border-y border-white/10 py-3 text-sm">
          <span className="app-muted">الرصيد المسجل حاليًا</span>
          <strong className="tabular-nums">{quantityText(editingExpected)}</strong>
        </div>
        <div>
          <label className="mb-2 block text-sm" htmlFor="edit-count-observed">الكمية الفعلية</label>
          <input id="edit-count-observed" className="app-field" type="number" min="0" step="0.01" autoFocus disabled={editBusy} value={editObserved} onChange={event => setEditObserved(event.target.value)} />
        </div>
        {editDifference !== null && (
          <div className="flex items-center justify-between text-sm">
            <span className="app-muted">فرق الجرد الجديد</span>
            <strong dir="auto" className="tabular-nums">{signedQuantity(editDifference)}</strong>
          </div>
        )}
        {editReasonNeeded && (
          <div>
            <label className="mb-2 block text-sm" htmlFor="edit-count-reason">سبب فرق الجرد <span className="text-primary">إجباري</span></label>
            <textarea id="edit-count-reason" className="app-field min-h-24" maxLength={500} disabled={editBusy} value={editReason} onChange={event => setEditReason(event.target.value)} placeholder="اشرح سبب الفرق ليراجعه المدير" />
            <p className="app-muted mt-1 text-xs">٣ أحرف على الأقل</p>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="app-primary-button" disabled={editBusy || !editValidObserved || (editReasonNeeded && editReason.trim().length < 3)} onClick={() => void saveEditCount()}>
            {editBusy ? "جارٍ الحفظ…" : isAdmin ? "حفظ واعتماد التعديل" : "حفظ وإعادة إرسال للمدير"}
          </button>
          <button type="button" className="app-secondary-button" disabled={editBusy} onClick={() => closeEditCount()}>إلغاء</button>
        </div>
      </div>
    </div>, document.body)}
    {showReceiveModal && <ReceiveStockPanel onClose={() => setShowReceiveModal(false)} onSaved={refreshData} />}
  </div>;
}
