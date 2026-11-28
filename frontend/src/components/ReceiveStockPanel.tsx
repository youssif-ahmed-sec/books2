"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { fetchApi } from "@/lib/api";
import { sendLocalPrint } from "@/lib/localPrint";
import { ProductSelect } from "@/components/ProductSelect";
import { ZeroHintNumberInput } from "@/components/ZeroHintNumberInput";
import { emptyBarcodeScanCapture, englishBarcodeFromScan, recordBarcodeScanKey } from "@/lib/barcodeScanner";
import { TopNavSearchPortal } from "@/lib/topNavSearchPortal";
import { useHydrated } from "@/lib/useHydrated";

type Choice = { id: string; name?: string };
type Product = { id: string; name_ar: string; sku: string; barcode?: string; base_unit: string; cost?: number | string; supplier_id?: string; is_bundle?: boolean; units?: Array<{ barcode?: string }> };
type Line = { product: Product; quantity: string; unitCost: string };
type Receipt = {
  id: string; public_number: number; created_at: string; supplier_name: string; warehouse_name: string;
  employee_name?: string;
  supplier_document?: string | null;
  lines: Array<{ product_id: string; product_name: string; unit_name: string; quantity: number; unit_cost: number | null }>;
};

export default function ReceiveStockPanel({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const hydrated = useHydrated();
  const [suppliers, setSuppliers] = useState<Choice[]>([]);
  const [warehouses, setWarehouses] = useState<Choice[]>([]);
  const [warehousesLoaded, setWarehousesLoaded] = useState(false);
  const [search, setSearch] = useState("");
  const [matches, setMatches] = useState<Product[]>([]);
  const [lines, setLines] = useState<Line[]>([]);
  const [supplierId, setSupplierId] = useState("");
  const [newSupplierOpen, setNewSupplierOpen] = useState(false);
  const [newSupplierName, setNewSupplierName] = useState("");
  const [newSupplierPhone, setNewSupplierPhone] = useState("");
  const [creatingSupplier, setCreatingSupplier] = useState(false);
  const [warehouseId, setWarehouseId] = useState("");
  const [reference, setReference] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [printing, setPrinting] = useState(false);
  const receiptRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const scanKeys = useRef(emptyBarcodeScanCapture());
  const scannedSearch = useRef<string | null>(null);

  useEffect(() => {
    Promise.all([fetchApi("/products/suppliers"), fetchApi("/inventory/warehouses")])
      .then(([supplierResult, warehouseResult]) => {
        setSuppliers(supplierResult.data || supplierResult || []);
        setWarehouses(warehouseResult);
        setWarehousesLoaded(true);
      })
      .catch(() => setError("تعذر تحميل الموردين أو المخازن"));
  }, []);

  async function createSupplier() {
    if (newSupplierName.trim().length < 2) { setError("اكتب اسم المورد أولًا."); return; }
    setCreatingSupplier(true);
    setError("");
    try {
      const created = await fetchApi("/suppliers/quick", { method: "POST", body: JSON.stringify({
        name: newSupplierName.trim(), phone: newSupplierPhone.trim() || null,
      }) });
      setSuppliers(previous => [...previous, created].sort((a, b) => (a.name || "").localeCompare(b.name || "", "ar")));
      setSupplierId(created.id);
      setNewSupplierOpen(false);
      setNewSupplierName("");
      setNewSupplierPhone("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر إضافة المورد");
    } finally {
      setCreatingSupplier(false);
    }
  }

  function addProduct(product: Product) {
    if (!supplierId && product.supplier_id) {
      setSupplierId(product.supplier_id);
    }
    setLines(previous => {
      const existing = previous.find(line => line.product.id === product.id);
      if (!existing) {
        const defaultCost = product.cost != null && Number(product.cost) > 0 ? String(product.cost) : "";
        return [...previous, { product, quantity: "1", unitCost: defaultCost }];
      }
      return previous.map(line => line.product.id === product.id
        ? { ...line, quantity: String(Number(line.quantity || 0) + 1) } : line);
    });
    setSearch("");
    setMatches([]);
    setError("");
    searchInput.current?.focus();
  }

  async function findProduct(event: FormEvent) {
    event.preventDefault();
    const term = scannedSearch.current || search.trim();
    scannedSearch.current = null;
    if (!term) return;
    try {
      const result = await fetchApi(`/products?is_bundle=false&search=${encodeURIComponent(term)}&limit=20`);
      const found: Product[] = (result.data || []).filter((product: Product) => !product.is_bundle);
      const exact = found.filter(product => [product.sku, product.barcode, product.name_ar, ...(product.units || []).map(unit => unit.barcode)]
        .some(value => value?.toLocaleLowerCase() === term.toLocaleLowerCase()));
      if (exact.length === 1) return addProduct(exact[0]);
      if (found.length === 1) return addProduct(found[0]);
      setMatches(found);
      setError(found.length ? "يوجد أكثر من صنف مطابق؛ اختر الصنف من النتائج." : "لم يُعثر على صنف بهذا الاسم أو الباركود.");
    } catch {
      setError("تعذر البحث عن المنتج");
    }
  }

  async function save() {
    const selectedWarehouseId = warehouses.length === 1 ? warehouses[0].id : warehouseId;
    if (!supplierId || !selectedWarehouseId || lines.length === 0 ||
        lines.some(line => !Number.isFinite(Number(line.quantity)) || Number(line.quantity) <= 0 || Number(line.quantity) > 99999999)) {
      setError("حدد المورد والمخزن وأضف أصنافًا بكميات موجبة.");
      return;
    }
    if (lines.some(line => line.unitCost.trim() !== "" && (!/^\d+(?:\.\d{1,2})?$/.test(line.unitCost.trim()) ||
        !Number.isFinite(Number(line.unitCost)) || Number(line.unitCost) > 999999999))) {
      setError("سعر شراء القطعة (إن وجد) يجب أن يكون بصفر أو أكثر وحتى منزلتين عشريتين.");
      return;
    }
    const payload = {
      supplier_id: supplierId, warehouse_id: selectedWarehouseId,
      supplier_document: reference.trim() || null,
      lines: lines.map(line => ({
        product_id: line.product.id,
        quantity: line.quantity,
        unit_cost: line.unitCost.trim() ? line.unitCost.trim() : null
      })),
    };
    const fingerprint = JSON.stringify(payload);
    if (receiptRequest.current?.fingerprint !== fingerprint) {
      receiptRequest.current = { fingerprint, id: crypto.randomUUID() };
    }
    setSaving(true);
    setError("");
    try {
      const saved = await fetchApi("/inventory/receipts", {
        method: "POST",
        body: JSON.stringify({ ...payload, request_id: receiptRequest.current.id }),
      }) as Receipt;
      setReceipt(saved);
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر حفظ فاتورة الاستلام");
    } finally {
      setSaving(false);
    }
  }

  async function printReceipt() {
    if (!receipt) return;
    setPrinting(true);
    setError("");
    try {
      await sendLocalPrint({
        id: receipt.id, created_at: receipt.created_at,
        employee_name: receipt.employee_name, operation_type: "stock_receipt",
        supplier_name: receipt.supplier_name, warehouse_name: receipt.warehouse_name,
        supplier_document: receipt.supplier_document,
        cart: receipt.lines.map(line => ({ name: line.product_name, unit: line.unit_name, qty: Number(line.quantity) })),
      }, "stock_receipt");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر إرسال فاتورة الاستلام للطابعة");
    } finally {
      setPrinting(false);
    }
  }

  if (!hydrated) return null;

  return createPortal(
    <div className="motion-overlay fixed inset-0 z-[100] bg-black/80 backdrop-blur-sm flex items-start sm:items-center justify-center px-3 sm:px-5 pt-28 sm:pt-32 pb-4" dir="rtl" role="dialog" aria-modal="true" aria-label={receipt ? "فاتورة استلام المخزون" : "استلام مخزون"}>
      <div className="motion-dialog app-panel app-dialog-surface w-full max-w-3xl max-h-[calc(100vh-8.5rem)] overflow-y-auto p-5 sm:p-7 space-y-5">
        <div className="flex items-center justify-between gap-3">
          <div><h2 className="text-xl font-bold">{receipt ? "فاتورة استلام المخزون" : "استلام مخزون"}</h2>
            {receipt && <p className="app-muted text-sm">رقم {receipt.public_number}</p>}</div>
          <button type="button" onClick={onClose} className="app-muted hover:text-white">إغلاق</button>
        </div>
        {receipt ? <>
          <div className="grid gap-2 sm:grid-cols-2 text-sm"><p>المورد: <strong>{receipt.supplier_name}</strong></p><p>المخزن: <strong>{receipt.warehouse_name}</strong></p>
            <p>التاريخ: <strong>{new Date(receipt.created_at).toLocaleString("ar-EG", { timeZone: "Africa/Cairo" })}</strong></p>
            {receipt.supplier_document && <p>مستند المورد: <strong>{receipt.supplier_document}</strong></p>}</div>
          <div className="overflow-x-auto rounded-xl border border-white/10"><table className="w-full text-sm text-center"><thead className="app-table-head"><tr><th className="p-3">الصنف</th><th className="p-3">الوحدة الأساسية</th><th className="p-3">الكمية المستلمة</th><th className="p-3">سعر شراء القطعة</th></tr></thead>
            <tbody>{receipt.lines.map(line => <tr key={line.product_id} className="border-t border-white/10"><td className="p-3">{line.product_name}</td><td className="p-3">{line.unit_name}</td><td className="p-3">{line.quantity}</td><td className="p-3 whitespace-nowrap">{line.unit_cost == null ? "—" : `${Number(line.unit_cost).toFixed(2)} ج.م`}</td></tr>)}</tbody></table></div>
          <button type="button" disabled={printing} onClick={printReceipt} className="app-primary-button w-full">{printing ? "جارٍ الإرسال..." : "طباعة فاتورة الاستلام عبر التطبيق المحلي"}</button>
        </> : <>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2"><div className="min-w-48 flex-1"><ProductSelect label="المورد" value={supplierId} onChange={setSupplierId} placeholder="اختر المورد" options={suppliers.map(supplier => ({ value: supplier.id, label: supplier.name || "" }))} /></div><button type="button" className="text-sm font-bold text-primary hover:underline" onClick={() => setNewSupplierOpen(open => !open)}>المورد غير موجود؟</button></div>
            {warehouses.length === 1 ? <p className="app-muted self-center text-sm">المخزن: <strong className="text-white">{warehouses[0].name}</strong></p> : warehouses.length > 1 ?
              <ProductSelect label="المخزن" value={warehouseId} onChange={setWarehouseId} placeholder="اختر المخزن" options={warehouses.map(warehouse => ({ value: warehouse.id, label: warehouse.name || "" }))} /> :
              warehousesLoaded && <p role="alert" className="text-red-400">لا يوجد مخزن نشط.</p>}
          </div>
          {newSupplierOpen && <div className="grid gap-2 rounded-xl border border-white/10 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"><label className="text-sm">اسم المورد<input className="app-field mt-2" value={newSupplierName} onChange={event => setNewSupplierName(event.target.value)} /></label><label className="text-sm">الهاتف · اختياري<input className="app-field mt-2" value={newSupplierPhone} onChange={event => setNewSupplierPhone(event.target.value)} /></label><button type="button" className="app-secondary-button" disabled={creatingSupplier} onClick={createSupplier}>{creatingSupplier ? "جارٍ الحفظ..." : "إضافة واختيار"}</button></div>}
          <TopNavSearchPortal overlay><form onSubmit={findProduct} className="flex w-full min-w-0 gap-2">
            <div className="flex w-full min-w-0 gap-2"><input id="receiving-search" ref={searchInput} autoFocus value={search} onChange={event => { setSearch(event.target.value); setMatches([]); }} onKeyDown={event => {
              if (event.key !== "Enter") {
                if (!event.nativeEvent.isComposing) recordBarcodeScanKey(scanKeys.current, event);
                return;
              }
              const code = englishBarcodeFromScan(scanKeys.current, event.currentTarget.value.trim());
              if (code) { scannedSearch.current = code; setSearch(code); }
            }} placeholder="امسح الباركود أو اكتب اسم الصنف للاستلام" aria-label="بحث صنف الاستلام" className="app-search app-search-focus min-w-0 flex-1 rounded-full px-4" />
              <button type="submit" className="app-secondary-button !px-3">إضافة</button></div></form></TopNavSearchPortal>
          {matches.length > 0 && <div className="max-h-44 overflow-y-auto rounded-xl border border-white/10" role="listbox" aria-label="الأصناف المطابقة">{matches.map(product =>
            <button type="button" role="option" aria-selected="false" key={product.id} onClick={() => addProduct(product)} className="block w-full border-b border-white/10 px-3 py-2 text-right hover:bg-white/10">{product.name_ar} <span className="app-muted text-xs">{product.sku}</span></button>)}</div>}
          <div className="overflow-x-auto rounded-xl border border-white/10"><table className="w-full text-sm text-center"><thead className="app-table-head"><tr><th className="p-3">الصنف</th><th className="p-3">الكمية بالوحدة الأساسية</th><th className="p-3">سعر شراء القطعة · اختياري</th><th className="p-3">حذف</th></tr></thead><tbody>
            {lines.length === 0 ? <tr><td colSpan={4} className="p-5 text-center app-muted">لم تُضف أصناف بعد</td></tr> : lines.map(line => <tr key={line.product.id} className="border-t border-white/10"><td className="p-3">{line.product.name_ar} <span className="app-muted">· {line.product.base_unit}</span></td>
              <td className="p-3"><ZeroHintNumberInput aria-label={`كمية ${line.product.name_ar}`} min="0.01" max="99999999" step="0.01" value={line.quantity} onChange={event => setLines(previous => previous.map(item => item.product.id === line.product.id ? { ...item, quantity: event.target.value } : item))} className="app-field mx-auto w-28 text-center" /></td>
              <td className="p-3"><ZeroHintNumberInput aria-label={`سعر شراء القطعة من ${line.product.name_ar}`} placeholder="0.00 · اختياري" min="0" max="999999999" step="0.01" value={line.unitCost} onChange={event => setLines(previous => previous.map(item => item.product.id === line.product.id ? { ...item, unitCost: event.target.value } : item))} className="app-field mx-auto w-32 text-center" /></td>
              <td className="p-3"><button type="button" aria-label={`حذف ${line.product.name_ar}`} onClick={() => setLines(previous => previous.filter(item => item.product.id !== line.product.id))} className="text-red-300 hover:text-red-200">حذف</button></td></tr>)}</tbody></table></div>
          <label className="app-muted block text-sm">رقم مستند المورد · اختياري<input value={reference} onChange={event => setReference(event.target.value)} className="app-field mt-2" /></label>
          <button type="button" disabled={saving || warehouses.length === 0 || lines.length === 0} onClick={save} className="app-primary-button w-full">{saving ? "جارٍ الحفظ..." : "حفظ فاتورة الاستلام"}</button>
        </>}
        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      </div>
    </div>,
    document.body
  );
}
