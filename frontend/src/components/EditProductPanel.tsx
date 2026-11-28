"use client";

import { notifyError, notifySuccess } from "@/lib/notifications";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import { fetchApi } from "@/lib/api";
import { marginFromPrice, pricesFromMargins, type PriceMargins, type TierPrices } from "@/lib/pricing";
import { z } from "zod";
import UnitBarcodeField from "@/components/UnitBarcodeField";
import { ZeroHintNumberInput } from "@/components/ZeroHintNumberInput";
import { ProductSelect } from "@/components/ProductSelect";
import { productFormErrors, productSaveError } from "@/lib/productFormErrors";
import { refreshNotificationBell } from "@/lib/notificationEvents";
import { optimizeProductImage } from "@/lib/productImage";
import StockQuantityDialog from "@/components/StockQuantityDialog";
import { useHydrated } from "@/lib/useHydrated";

const unitSchema = z.object({
  id: z.string(),
  name: z.string().min(1, "اسم الوحدة مطلوب"),
  conversionFactor: z.coerce.number().min(1, "يجب أن يكون عامل التحويل أكبر من 0"),
  sku: z.string().max(64).regex(/^[\x20-\x7E]*$/, "باركود الوحدة يجب أن يحتوي على أحرف وأرقام إنجليزية").optional(),
  stock: z.coerce.number().min(0, "لا يمكن أن يكون المخزون بالسالب"),
  isBase: z.boolean(),
  retailPrice: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "مطلوب رقم صحيح"),
  semiWholesalePrice: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "مطلوب رقم صحيح"),
  wholesalePrice: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "مطلوب رقم صحيح"),
  superWholesalePrice: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "مطلوب رقم صحيح"),
  vipPrice: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "مطلوب رقم صحيح"),
});

const productFormSchema = z.object({
  nameAr: z.string().min(2, "اسم المنتج مطلوب"),
  nameEn: z.string().optional(),
  barcode: z.string().max(64).regex(/^[\x20-\x7E]*$/, "باركود العلبة يجب أن يحتوي على أحرف وأرقام إنجليزية").optional().or(z.literal("")),
  category_id: z.string().min(1, "التصنيف مطلوب"),
  supplier_id: z.string().min(1, "المورد الأساسي مطلوب"),
  subCategory_id: z.string().min(1, "الفئة الفرعية مطلوبة"),
  brand_id: z.string().min(1, "العلامة التجارية مطلوبة"),
  active: z.boolean(),
  description: z.string().optional(),
  imageUrl: z.string().optional(),
  warehouseLocation: z.string().optional(),
  costPrice: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "السعر مطلوب"),
  vatRate: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "الضريبة مطلوبة"),
  minStockLevel: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "الحد الأدنى مطلوب"),
  maxStockLevel: z.string().refine(val => !isNaN(parseFloat(val)) && parseFloat(val) >= 0, "الحد الأقصى مطلوب"),
  is_bundle: z.boolean().optional(),
  units: z.array(unitSchema).min(1, "يجب إضافة وحدة واحدة على الأقل"),
});

interface ProductUnit {
  id: string;
  name: string;
  conversionFactor: number;
  sku: string;
  stock: number;
  isBase: boolean;
  retailPrice: string;
  semiWholesalePrice: string;
  wholesalePrice: string;
  superWholesalePrice: string;
  vipPrice: string;
}

interface GlobalUnit {
  id: string;
  name: string;
  conversion_factor: number;
}

interface CatalogOption { id: string; name_ar: string; name_en: string; category_id?: string }
interface SupplierOption { id: string; name: string }
interface SavedPrice { price_level: string; price: number }
interface SavedUnit {
  id: string;
  unit_name: string;
  conversion_factor: number;
  barcode?: string | null;
  prices?: SavedPrice[];
}

interface EditProductPanelProps {
  productId: string;
  onClose: () => void;
  onSuccess: () => void;
  onDelete?: () => void;
  approvalRequired?: boolean;
}

export function EditProductPanel({ productId, onClose, onSuccess, onDelete, approvalRequired = false }: EditProductPanelProps) {
  const hydrated = useHydrated();
  useEffect(() => {
    document.body.classList.add("product-panel-open");
    return () => document.body.classList.remove("product-panel-open");
  }, []);

  const [isSaving, setIsSaving] = useState(false);
  const [editingQuantity, setEditingQuantity] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [form, setForm] = useState({
    sku: "",
    nameAr: "",
    nameEn: "",
    barcode: "",
    category_id: "",
    supplier_id: "",
    subCategory_id: "",
    brand_id: "",
    active: true,
    description: "",
    imageUrl: "",
    warehouseLocation: "",
    costPrice: "0",
    vatRate: "0",
    profitMargin: "0",
    semiWholesaleMargin: "0",
    wholesaleMargin: "0",
    superWholesaleMargin: "0",
    vipMargin: "0",
    minStockLevel: "0",
    maxStockLevel: "0",
    is_bundle: false,
  });

  const [isUploadingImage, setIsUploadingImage] = useState(false);

  const [units, setUnits] = useState<ProductUnit[]>([
    { id: "1", name: "قطعة", conversionFactor: 1, sku: "", stock: 0, isBase: true, retailPrice: "0", semiWholesalePrice: "0", wholesalePrice: "0", superWholesalePrice: "0", vipPrice: "0" },
  ]);
  const [savedBarcodeIds, setSavedBarcodeIds] = useState<string[]>([]);
  const [savedProductBarcode, setSavedProductBarcode] = useState<string | null>(null);

  const recalculatePrices = (cost: string, vat: string, margins: PriceMargins, tier?: keyof TierPrices) => {
    setUnits(previous => previous.map(unit => {
      const calculated = pricesFromMargins(cost, vat, unit.conversionFactor, margins);
      return tier ? { ...unit, [tier]: calculated[tier] } : { ...unit, ...calculated };
    }));
  };

  const [globalUnits, setGlobalUnits] = useState<GlobalUnit[]>([]);
  const [showNewUnitDialog, setShowNewUnitDialog] = useState(false);
  const [newGlobalUnit, setNewGlobalUnit] = useState({ name: "", conversion_factor: 1 });

  const [categoriesList, setCategoriesList] = useState<CatalogOption[]>([]);
  const [subcategoriesList, setSubcategoriesList] = useState<CatalogOption[]>([]);
  const [brandsList, setBrandsList] = useState<CatalogOption[]>([]);
  const [suppliersList, setSuppliersList] = useState<SupplierOption[]>([]);

  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    async function loadProduct() {
      try {
        setIsLoading(true);
        const data = await fetchApi(`/products/${productId}`);
        const basePrices: SavedPrice[] = data.units?.find((unit: SavedUnit) => unit.unit_name === data.base_unit)?.prices || [];
        const baseRetail = Number(basePrices.find(price => price.price_level === "Retail")?.price || 0);
        const baseTier = (level: string) => Number(basePrices.find(price => price.price_level === level)?.price ?? baseRetail);
        setForm({
          sku: data.sku || "",
          nameAr: data.name_ar || "",
          nameEn: data.name_en || "",
          barcode: data.barcode || "",
          category_id: data.category_id || "",
          supplier_id: data.supplier_id || "",
          subCategory_id: data.subcategory_id || "",
          brand_id: data.brand_id || "",
          active: data.is_active ?? true,
          description: data.description || "",
          imageUrl: data.image_url || "",
          warehouseLocation: data.warehouse_location || "",
          costPrice: data.cost?.toString() || "0",
          vatRate: data.tax_rate?.toString() || "0",
          profitMargin: marginFromPrice(
            baseRetail,
            Number(data.cost || 0), Number(data.tax_rate || 0), 1,
          ),
          semiWholesaleMargin: marginFromPrice(
            baseTier("Semi Wholesale"),
            Number(data.cost || 0), Number(data.tax_rate || 0), 1,
          ),
          wholesaleMargin: marginFromPrice(
            baseTier("Wholesale"),
            Number(data.cost || 0), Number(data.tax_rate || 0), 1,
          ),
          superWholesaleMargin: marginFromPrice(
            baseTier("Super Wholesale"),
            Number(data.cost || 0), Number(data.tax_rate || 0), 1,
          ),
          vipMargin: marginFromPrice(
            baseTier("VIP"),
            Number(data.cost || 0), Number(data.tax_rate || 0), 1,
          ),
          minStockLevel: data.min_stock_level?.toString() || "0",
          maxStockLevel: data.max_stock_level?.toString() || "0",
          is_bundle: false,
        });

        setSavedProductBarcode(data.barcode || null);
        if (data.units && data.units.length > 0) {
          setSavedBarcodeIds(data.units.filter((unit: SavedUnit) => !!unit.barcode).map((unit: SavedUnit) => unit.id));
          const loadedUnits = data.units.map((u: SavedUnit) => {
            const retail = u.prices?.find((p) => p.price_level === "Retail")?.price || 0;
            const semiWholesale = u.prices?.find((p) => p.price_level === "Semi Wholesale")?.price ?? retail;
            const wholesale = u.prices?.find((p) => p.price_level === "Wholesale")?.price ?? retail;
            const superWholesale = u.prices?.find((p) => p.price_level === "Super Wholesale")?.price ?? retail;
            const vip = u.prices?.find((p) => p.price_level === "VIP")?.price ?? retail;
            return {
              id: u.id,
              name: u.unit_name,
              conversionFactor: u.conversion_factor,
              sku: u.barcode || "",
              stock: u.unit_name === data.base_unit ? (data.current_stock || 0) : 0,
              isBase: u.unit_name === data.base_unit,
              retailPrice: retail.toString(),
              semiWholesalePrice: semiWholesale.toString(),
              wholesalePrice: wholesale.toString(),
              superWholesalePrice: superWholesale.toString(),
              vipPrice: vip.toString(),
            };
          });
          setUnits(loadedUnits);
        }

        setIsLoading(false);
      } catch (err) {
        console.error("Failed to load product", err);
        setIsLoading(false);
      }
    }
    if (productId) {
      loadProduct();
    }
  }, [productId]);

  useEffect(() => {
    async function loadGlobalUnits() {
      try {
        const data = await fetchApi("/global-units");
        setGlobalUnits(data);
      } catch (err) {
        console.error("Failed to load global units:", err);
      }
    }
    async function loadDropdowns() {
      try {
        const [cats, subcats, brnds, supps] = await Promise.all([
          fetchApi("/products/categories"),
          fetchApi("/products/subcategories"),
          fetchApi("/products/brands"),
          fetchApi("/products/suppliers"),
        ]);
        setCategoriesList(cats);
        setSubcategoriesList(subcats);
        setBrandsList(brnds);
        setSuppliersList(supps);
      } catch (err) {
        console.error("Failed to load dropdowns:", err);
      }
    }
    loadGlobalUnits();
    loadDropdowns();
  }, []);

  const addUnit = () => {
    setUnits([
      ...units,
      {
        id: Date.now().toString(),
        name: "",
        conversionFactor: 1,
        sku: "",
        stock: 0,
        isBase: false,
        ...pricesFromMargins(form.costPrice, form.vatRate, 1, form),
      },
    ]);
  };

  const updateUnit = (id: string, field: keyof ProductUnit, value: ProductUnit[keyof ProductUnit]) => {
    setUnits(prev => prev.map(u => {
      if (u.id !== id) return u;
      const updated = { ...u, [field]: value };
      return field === "conversionFactor"
        ? { ...updated, ...pricesFromMargins(form.costPrice, form.vatRate, Number(value), form) }
        : updated;
    }));
  };

  const deleteUnit = (id: string) => {
    setUnits(units.filter(u => u.id !== id));
  };

  const handleCreateGlobalUnit = async () => {
    if (!newGlobalUnit.name.trim()) return;
    try {
      const created = await fetchApi("/global-units", {
        method: "POST",
        body: JSON.stringify(newGlobalUnit)
      });
      setGlobalUnits([...globalUnits, created]);
      setShowNewUnitDialog(false);
      setNewGlobalUnit({ name: "", conversion_factor: 1 });

      setUnits([
        ...units,
        {
          id: Date.now().toString(),
          name: created.name,
          conversionFactor: created.conversion_factor,
          sku: "",
          stock: 0,
          isBase: false,
          ...pricesFromMargins(form.costPrice, form.vatRate, created.conversion_factor, form),
        }
      ]);
    } catch (err) {
      console.error(err);
      notifyError("تعذر إضافة الوحدة. تأكد أنها غير مسجلة من قبل.");
    }
  };

  const baseUnitName = units.find(unit => unit.isBase)?.name || "قطعة";
  const totalBaseStock = units.reduce((acc, u) => acc + (u.stock * u.conversionFactor), 0);

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement> | React.DragEvent<HTMLDivElement>) => {
    let file: File | null = null;
    if ("dataTransfer" in e) {
      e.preventDefault();
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        file = e.dataTransfer.files[0];
      }
    } else if ("target" in e && e.target.files && e.target.files.length > 0) {
      file = e.target.files[0];
    }

    if (!file) return;

    setIsUploadingImage(true);

    try {
      const formData = new FormData();
      formData.append("file", await optimizeProductImage(file));
      const token = localStorage.getItem("access_token");

      const res = await fetch("/api/v1/upload/image", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`
        },
        body: formData,
      });

      if (!res.ok) {
        const errData = await res.json();
        throw new Error(errData.detail || "Upload failed");
      }

      const data = await res.json();
      if (data.secure_url) {
        setForm({ ...form, imageUrl: data.secure_url });
      } else {
        throw new Error("Upload failed");
      }
    } catch (err) {
      console.error("Image upload failed:", err);
      notifyError("فشل رفع الصورة");
    } finally {
      setIsUploadingImage(false);
    }
  };

  const handleSave = async () => {
    try {
      const validationResult = productFormSchema.safeParse({
        ...form,
        units
      });

      if (!validationResult.success) {
        const validation = productFormErrors(validationResult.error.issues, units);
        setErrors(validation.fields);
        console.error("Validation Failed:", validationResult.error.issues);
        notifyError(validation.message);
        return;
      }
      setErrors([]);

      setIsSaving(true);
      const payload = {
        sku: form.sku,
        barcode: form.barcode.trim() || null,
        name_en: form.nameEn.trim(),
        name_ar: form.nameAr,
        base_unit: units.find(u => u.isBase)?.name || "Piece",
        cost: parseFloat(form.costPrice) || 0,
        tax_rate: parseFloat(form.vatRate) || 0,
        min_stock_level: parseFloat(form.minStockLevel) || 0,
        max_stock_level: parseFloat(form.maxStockLevel) || 0,
        description: form.description,
        image_url: form.imageUrl,
        warehouse_location: form.warehouseLocation,
        is_active: form.active,
        is_bundle: false,
        category_id: form.category_id && form.category_id !== "" ? form.category_id : null,
        subcategory_id: form.subCategory_id && form.subCategory_id !== "" ? form.subCategory_id : null,
        brand_id: form.brand_id && form.brand_id !== "" ? form.brand_id : null,
        supplier_id: form.supplier_id && form.supplier_id !== "" ? form.supplier_id : null,
        units: units.map(u => ({
          ...( /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(u.id) ? { id: u.id } : {} ),
          unit_name: u.name || "Unknown",
          conversion_factor: u.conversionFactor,
          barcode: u.sku.trim() || null,
          prices: [
            { price_level: "Retail", price_type: "retail", price: parseFloat(u.retailPrice) || 0 },
            { price_level: "Semi Wholesale", price_type: "semi_wholesale", price: parseFloat(u.semiWholesalePrice) || 0 },
            { price_level: "Wholesale", price_type: "wholesale", price: parseFloat(u.wholesalePrice) || 0 },
            { price_level: "Super Wholesale", price_type: "super_wholesale", price: parseFloat(u.superWholesalePrice) || 0 },
            { price_level: "VIP", price_type: "vip", price: parseFloat(u.vipPrice) || 0 },
          ]
        })),
        bundle_components: [],
      };

      if (approvalRequired) {
        await fetchApi("/product-approvals", {
          method: "POST",
          body: JSON.stringify({ product_id: productId, action: "UPDATE", proposed: payload }),
        });
        notifySuccess("اترسل طلب التعديل للمدير. بيانات المنتج لسه زي ما هي لحد الموافقة.");
      } else {
        await fetchApi(`/products/${productId}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
      }
      refreshNotificationBell();

      onClose();
      if (!approvalRequired) onSuccess();
    } catch (err) {
      console.error("Failed to save product:", err);
      notifyError(productSaveError(err));
    } finally {
      setIsSaving(false);
    }
  };

  if (!hydrated) return null;

  return createPortal(
    <>
      {/* Backdrop */}
      <div
        className="motion-overlay fixed inset-0 bg-black/80 backdrop-blur-sm z-[100]"
        onClick={onClose}
      />

      {/* Slide-over Panel */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="تعديل منتج"
        dir="rtl"
        className="product-editor-panel fixed top-0 bottom-0 left-0 w-full max-w-[1160px] bg-[var(--color-surface-container-lowest)] text-[var(--color-on-surface)] z-[105] shadow-[0_0_80px_rgba(0,0,0,0.75)] flex flex-col animate-slide-in-left border-r border-current/10"
      >
        {/* Solid Sticky Header */}
        <header className="px-5 py-4 sm:px-8 flex justify-between items-center gap-4 border-b border-current/10 bg-[var(--color-surface-container-lowest)] sticky top-0 z-10 shrink-0">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-xl sm:text-2xl font-bold leading-tight">تعديل منتج</h2>
              {!isLoading && (
                <button
                  type="button"
                  onClick={() => setForm(prev => ({ ...prev, active: !prev.active }))}
                  aria-pressed={form.active}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold border transition-colors ${
                    form.active
                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                      : "bg-red-500/15 text-red-400 border-red-500/30"
                  }`}
                >
                  <span className={`h-2 w-2 rounded-full ${form.active ? "bg-emerald-400" : "bg-red-400"}`} aria-hidden="true" />
                  {form.active ? "نشط" : "غير نشط"}
                </button>
              )}
            </div>
            {!isLoading && (form.nameAr || form.sku) && (
              <p className="app-muted text-xs sm:text-sm truncate">
                {form.nameAr}
                {form.nameAr && form.sku ? " · " : ""}
                {form.sku && <span className="font-mono" dir="ltr">{form.sku}</span>}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="إغلاق"
            onClick={onClose}
            className="app-icon-button !w-10 !h-10"
          >
            <span className="material-symbols-outlined text-xl" aria-hidden="true">close</span>
          </button>
        </header>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-5 py-6 sm:px-8 space-y-6 custom-scrollbar">
          {isLoading ? (
            <div className="space-y-6" role="status" aria-label="جاري تحميل بيانات المنتج">
              <span className="sr-only">جاري تحميل بيانات المنتج</span>
              <div className="rounded-2xl border border-current/10 bg-[var(--color-surface-container-low)] p-6 space-y-4">
                <span className="app-skeleton h-6 w-40" />
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  <span className="app-skeleton h-12 w-full rounded-xl" />
                  <span className="app-skeleton h-12 w-full rounded-xl" />
                  <span className="app-skeleton h-12 w-full rounded-xl" />
                  <span className="app-skeleton h-12 w-full rounded-xl" />
                  <span className="app-skeleton h-12 w-full rounded-xl" />
                  <span className="app-skeleton h-12 w-full rounded-xl" />
                </div>
              </div>
              <div className="rounded-2xl border border-current/10 bg-[var(--color-surface-container-low)] p-6 space-y-4">
                <span className="app-skeleton h-6 w-48" />
                <span className="app-skeleton h-32 w-full rounded-xl" />
              </div>
            </div>
          ) : (
            <>
              {/* Section 1: Basic Info & Image */}
              <section className="rounded-2xl border border-current/10 bg-[var(--color-surface-container-low)] p-5 sm:p-6 space-y-5">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-primary/15 flex items-center justify-center text-primary shrink-0">
                    <span className="material-symbols-outlined text-xl" aria-hidden="true">info</span>
                  </div>
                  <h3 className="text-lg font-bold">البيانات الأساسية والصورة</h3>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                  <div className="lg:col-span-8 grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="sm:col-span-2">
                      <label htmlFor="edit-product-name-ar" className="block text-sm font-semibold mb-1.5">
                        اسم المنتج بالعربية <span className="text-primary">*</span>
                      </label>
                      <input
                        id="edit-product-name-ar"
                        type="text"
                        placeholder="اسم المنتج بالعربية"
                        value={form.nameAr}
                        onChange={(e) => {
                          setForm({ ...form, nameAr: e.target.value });
                          if (errors.includes("nameAr")) setErrors(errors.filter(err => err !== "nameAr"));
                        }}
                        className={`app-field font-semibold ${errors.includes("nameAr") ? "!border-red-500" : ""}`}
                      />
                    </div>

                    <div>
                      <label htmlFor="edit-product-name-en" className="block text-sm font-semibold mb-1.5">
                        الاسم بالإنجليزية · اختياري
                      </label>
                      <input
                        id="edit-product-name-en"
                        dir="ltr"
                        type="text"
                        placeholder="اسم المنتج بالإنجليزية"
                        value={form.nameEn}
                        onChange={(e) => {
                          setForm({ ...form, nameEn: e.target.value });
                          if (errors.includes("nameEn")) setErrors(errors.filter(err => err !== "nameEn"));
                        }}
                        className={`app-field ${errors.includes("nameEn") ? "!border-red-500" : ""}`}
                      />
                    </div>

                    <div>
                      <label htmlFor="edit-product-location" className="block text-sm font-semibold mb-1.5">
                        مكان الصنف بالمخزن · اختياري
                      </label>
                      <input
                        id="edit-product-location"
                        type="text"
                        placeholder="مثال: رف أ · صف ٣"
                        value={form.warehouseLocation}
                        onChange={event => setForm({ ...form, warehouseLocation: event.target.value })}
                        className="app-field"
                      />
                    </div>

                    <div>
                      <span className="block text-sm font-semibold mb-1.5">التصنيف <span className="text-primary">*</span></span>
                      <ProductSelect
                        label="التصنيف"
                        value={form.category_id}
                        placeholder="اختر الفئة"
                        options={categoriesList.map(c => ({ value: c.id, label: c.name_ar }))}
                        invalid={errors.includes("category_id")}
                        compact
                        onChange={value => {
                          setForm(previous => ({ ...previous, category_id: value, subCategory_id: "" }));
                          setErrors(previous => previous.filter(error => error !== "category_id"));
                        }}
                      />
                    </div>

                    <div>
                      <span className="block text-sm font-semibold mb-1.5">الفئة الفرعية <span className="text-primary">*</span></span>
                      <ProductSelect
                        label="الفئة الفرعية"
                        value={form.subCategory_id}
                        placeholder="اختر الفئة الفرعية"
                        options={subcategoriesList.filter(s => s.category_id === form.category_id).map(s => ({ value: s.id, label: s.name_ar }))}
                        invalid={errors.includes("subCategory_id")}
                        compact
                        onChange={value => {
                          setForm(previous => ({ ...previous, subCategory_id: value }));
                          setErrors(previous => previous.filter(error => error !== "subCategory_id"));
                        }}
                      />
                    </div>

                    <div>
                      <span className="block text-sm font-semibold mb-1.5">العلامة التجارية / دار النشر <span className="text-primary">*</span></span>
                      <ProductSelect
                        label="العلامة التجارية"
                        value={form.brand_id}
                        placeholder="اختر العلامة التجارية"
                        options={brandsList.map(b => ({ value: b.id, label: b.name_ar }))}
                        invalid={errors.includes("brand_id")}
                        compact
                        onChange={value => {
                          setForm(previous => ({ ...previous, brand_id: value }));
                          setErrors(previous => previous.filter(error => error !== "brand_id"));
                        }}
                      />
                    </div>

                    <div>
                      <span className="block text-sm font-semibold mb-1.5">المورد الأساسي <span className="text-primary">*</span></span>
                      <ProductSelect
                        label="المورد الأساسي"
                        value={form.supplier_id}
                        placeholder="اختر المورد"
                        options={suppliersList.map(s => ({ value: s.id, label: s.name }))}
                        invalid={errors.includes("supplier_id")}
                        compact
                        onChange={value => {
                          setForm(previous => ({ ...previous, supplier_id: value }));
                          setErrors(previous => previous.filter(error => error !== "supplier_id"));
                        }}
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label htmlFor="edit-product-description" className="block text-sm font-semibold mb-1.5">
                        وصف تفصيلي · اختياري
                      </label>
                      <textarea
                        id="edit-product-description"
                        placeholder="أدخل مواصفات المنتج، المؤلف، أو أي تفاصيل إضافية..."
                        value={form.description}
                        onChange={(e) => setForm({ ...form, description: e.target.value })}
                        rows={3}
                        className="app-field resize-y min-h-[84px]"
                      />
                    </div>
                  </div>

                  {/* Image Card */}
                  <div className="lg:col-span-4 space-y-2">
                    <span className="block text-sm font-semibold">صورة المنتج · اختياري</span>
                    <div
                      className="relative border-2 border-dashed border-current/15 rounded-2xl p-4 flex flex-col items-center justify-center gap-2 bg-[var(--color-surface-container)] hover:border-primary/50 transition-colors cursor-pointer group overflow-hidden min-h-[220px]"
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={handleImageUpload}
                      onClick={() => document.getElementById("edit-product-image-upload")?.click()}
                    >
                      <input
                        id="edit-product-image-upload"
                        type="file"
                        className="hidden"
                        accept="image/png, image/jpeg, image/webp"
                        onChange={handleImageUpload}
                      />

                      {isUploadingImage ? (
                        <div className="flex flex-col items-center gap-3">
                          <div className="w-10 h-10 border-4 border-primary/30 border-t-primary rounded-full animate-spin" />
                          <p className="text-primary font-bold text-sm">جاري الرفع...</p>
                        </div>
                      ) : form.imageUrl ? (
                        <div className="absolute inset-0 w-full h-full">
                          <Image src={form.imageUrl} alt="معاينة صورة المنتج" fill className="object-contain p-3" />
                          <div className="absolute inset-0 bg-black/65 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
                            <span className="bg-primary text-white px-4 py-2 rounded-full text-sm font-bold">تغيير الصورة</span>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center text-primary group-hover:scale-105 transition-transform">
                            <span className="material-symbols-outlined text-3xl" aria-hidden="true">upload_file</span>
                          </div>
                          <div className="text-center space-y-1">
                            <p className="font-bold text-sm">اسحب الصورة هنا أو اضغط للاختيار</p>
                            <p className="app-muted text-xs">JPG، PNG، WebP · بحد أقصى 5 ميجابايت</p>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </section>

              {/* Section 2: Stock, Units & Barcodes */}
              <section className="rounded-2xl border border-current/10 bg-[var(--color-surface-container-low)] p-5 sm:p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-primary/15 flex items-center justify-center text-primary shrink-0">
                      <span className="material-symbols-outlined text-xl" aria-hidden="true">layers</span>
                    </div>
                    <h3 className="text-lg font-bold">المخزون والوحدات والباركود</h3>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="bg-primary/15 text-primary px-3.5 py-2 rounded-full text-xs sm:text-sm font-bold inline-flex items-center gap-1.5 border border-primary/25 tabular-nums">
                      <span className="material-symbols-outlined text-base" aria-hidden="true">inventory_2</span>
                      الرصيد الحالي · {totalBaseStock} {baseUnitName}
                    </span>
                    <button type="button" className="app-secondary-button !px-4 !py-2 text-xs sm:text-sm" onClick={() => setEditingQuantity(true)}>
                      تعديل الكمية
                    </button>
                    <button
                      type="button"
                      onClick={addUnit}
                      className="app-primary-button !px-4 !py-2 text-xs sm:text-sm"
                    >
                      <span className="material-symbols-outlined text-base" aria-hidden="true">add</span>
                      إضافة وحدة جديدة
                    </button>
                  </div>
                </div>

                {/* Stock Limits */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-xl border border-current/10 bg-[var(--color-surface-container)] p-4">
                  <div>
                    <label htmlFor="edit-min-stock" className="block text-sm font-semibold mb-1.5">
                      الحد الأدنى للكمية · {baseUnitName}
                    </label>
                    <ZeroHintNumberInput
                      id="edit-min-stock"
                      value={form.minStockLevel}
                      onChange={(e) => setForm({ ...form, minStockLevel: e.target.value })}
                      className="app-field tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="edit-max-stock" className="block text-sm font-semibold mb-1.5">
                      الحد الأقصى للكمية · {baseUnitName}
                    </label>
                    <ZeroHintNumberInput
                      id="edit-max-stock"
                      value={form.maxStockLevel}
                      onChange={(e) => setForm({ ...form, maxStockLevel: e.target.value })}
                      className="app-field tabular-nums"
                    />
                  </div>
                </div>

                {/* Units Table */}
                <div className="product-units-scroll rounded-xl border border-current/10 bg-[var(--color-surface-container)] overflow-hidden">
                  <table className="product-units-table w-full">
                    <thead className="app-table-head">
                      <tr>
                        {["نوع الوحدة", "عامل التحويل", "باركود الوحدة · اختياري", "المخزون", "إجراءات"].map((h) => (
                          <th key={h} className="px-4 py-3.5 text-xs sm:text-sm font-bold whitespace-nowrap">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-current/10">
                      {units.map((unit) => (
                        <tr key={unit.id} className="app-table-row">
                          <td data-label="نوع الوحدة" className="px-4 py-4">
                            {unit.isBase ? (
                              <div className="flex flex-wrap items-center justify-center gap-2">
                                <span className="font-bold">{unit.name}</span>
                                <span className="app-muted rounded-full border border-current/15 px-2.5 py-0.5 text-[11px] font-semibold">الوحدة الأساسية</span>
                              </div>
                            ) : (
                              <div className="flex items-center gap-2">
                                <ProductSelect
                                  label={`وحدة ${unit.name}`}
                                  value={unit.name}
                                  placeholder="اختر الوحدة"
                                  compact
                                  options={[...globalUnits.map(gu => ({ value: gu.name, label: gu.name })), { value: "__ADD_NEW__", label: "+ إضافة وحدة جديدة بالكامل" }]}
                                  onChange={(val) => {
                                    if (val === "__ADD_NEW__") {
                                      setShowNewUnitDialog(true);
                                    } else {
                                      const selectedGlobal = globalUnits.find(gu => gu.name === val);
                                      updateUnit(unit.id, "name", val);
                                      if (selectedGlobal) {
                                        updateUnit(unit.id, "conversionFactor", selectedGlobal.conversion_factor);
                                      }
                                    }
                                  }}
                                />
                              </div>
                            )}
                          </td>
                          <td data-label="عامل التحويل" className="px-4 py-4">
                            {unit.isBase ? (
                              <span className="app-muted font-semibold tabular-nums" dir="ltr">{Number(unit.conversionFactor || 0).toFixed(1)}</span>
                            ) : (
                              <ZeroHintNumberInput
                                value={unit.conversionFactor || ""}
                                onChange={(e) => updateUnit(unit.id, "conversionFactor", parseFloat(e.target.value) || 0)}
                                className="product-unit-number"
                              />
                            )}
                          </td>
                          <td data-label="باركود الوحدة · اختياري" className="px-4 py-4">
                            <UnitBarcodeField
                              unitName={unit.name || "الوحدة"}
                              value={unit.sku}
                              readOnly={savedBarcodeIds.includes(unit.id)}
                              onChange={value => updateUnit(unit.id, "sku", value)}
                              {...(unit.isBase ? {
                                boxBarcode: form.barcode,
                                boxBarcodeReadOnly: !!savedProductBarcode,
                                onBoxBarcodeChange: (value: string) => {
                                  setForm(previous => ({ ...previous, barcode: value }));
                                  setErrors(previous => previous.filter(error => error !== "barcode"));
                                },
                              } : {})}
                            />
                          </td>
                          <td data-label="المخزون" className="px-4 py-4 whitespace-nowrap">
                            <span className="app-muted text-xs font-medium tabular-nums">
                              {unit.isBase ? `${totalBaseStock} ${unit.name}` : "يُحتسب بالوحدة الأساسية"}
                            </span>
                          </td>
                          <td data-label="إجراءات" className="px-4 py-4 text-center whitespace-nowrap">
                            {unit.isBase ? (
                              <span className="material-symbols-outlined app-muted opacity-50" title="الوحدة الأساسية لا تُحذف">lock</span>
                            ) : (
                              <button
                                type="button"
                                aria-label={`حذف وحدة ${unit.name || "الوحدة"}`}
                                onClick={() => deleteUnit(unit.id)}
                                className="w-9 h-9 rounded-full inline-flex items-center justify-center text-red-400 hover:bg-red-500/10 transition-colors"
                              >
                                <span className="material-symbols-outlined text-xl" aria-hidden="true">delete</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Section 3: Cost & Pricing */}
              <section className="rounded-2xl border border-current/10 bg-[var(--color-surface-container-low)] p-5 sm:p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-primary/15 flex items-center justify-center text-primary shrink-0">
                      <span className="material-symbols-outlined text-xl" aria-hidden="true">payments</span>
                    </div>
                    <div>
                      <h3 className="text-lg font-bold">التكلفة والتسعير · ج.م</h3>
                      <p className="app-muted text-xs">ضبط تكلفة الشراء والضريبة وهوامش الربح لجميع الشرائح</p>
                    </div>
                  </div>
                </div>

                {/* Cost, VAT & Margin Calculators */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 rounded-xl border border-current/10 bg-[var(--color-surface-container)] p-4">
                  <div>
                    <label htmlFor="edit-cost-price" className="block text-xs font-semibold mb-1.5">
                      تكلفة شراء {baseUnitName} · ج.م
                    </label>
                    <ZeroHintNumberInput
                      id="edit-cost-price"
                      value={form.costPrice}
                      onChange={(e) => {
                        const newCost = e.target.value;
                        setForm({ ...form, costPrice: newCost });
                        if (errors.includes("costPrice")) setErrors(errors.filter(err => err !== "costPrice"));
                        recalculatePrices(newCost, form.vatRate, form);
                      }}
                      className={`app-field font-bold text-primary tabular-nums ${errors.includes("costPrice") ? "!border-red-500" : ""}`}
                    />
                  </div>

                  <div>
                    <label htmlFor="edit-vat-rate" className="block text-xs font-semibold mb-1.5">
                      ضريبة القيمة المضافة · %
                    </label>
                    <ZeroHintNumberInput
                      id="edit-vat-rate"
                      value={form.vatRate}
                      onChange={(e) => {
                        const newVat = e.target.value;
                        setForm({ ...form, vatRate: newVat });
                        if (errors.includes("vatRate")) setErrors(errors.filter(err => err !== "vatRate"));
                        recalculatePrices(form.costPrice, newVat, form);
                      }}
                      className={`app-field font-bold tabular-nums ${errors.includes("vatRate") ? "!border-red-500" : ""}`}
                    />
                  </div>

                  <div>
                    <label htmlFor="edit-margin-retail" className="block text-xs font-semibold mb-1.5">
                      هامش المستهلك · %
                    </label>
                    <ZeroHintNumberInput
                      id="edit-margin-retail"
                      value={form.profitMargin}
                      onChange={(e) => {
                        const newMargin = e.target.value;
                        setForm({ ...form, profitMargin: newMargin });
                        recalculatePrices(form.costPrice, form.vatRate, { ...form, profitMargin: newMargin }, "retailPrice");
                      }}
                      className="app-field font-bold tabular-nums"
                    />
                  </div>

                  {([
                    { key: "semiWholesaleMargin", tier: "semiWholesalePrice", label: "هامش نصف الجملة · %" },
                    { key: "wholesaleMargin", tier: "wholesalePrice", label: "هامش الجملة · %" },
                    { key: "superWholesaleMargin", tier: "superWholesalePrice", label: "هامش سوبر جملة · %" },
                    { key: "vipMargin", tier: "vipPrice", label: "هامش كبار العملاء · %" },
                  ] as const).map(({ key, tier, label }) => (
                    <div key={key}>
                      <label htmlFor={`edit-${key}`} className="block text-xs font-semibold mb-1.5">{label}</label>
                      <ZeroHintNumberInput
                        id={`edit-${key}`}
                        step="0.01"
                        value={form[key]}
                        onChange={(event) => {
                          const value = event.target.value;
                          setForm(previous => ({ ...previous, [key]: value }));
                          recalculatePrices(form.costPrice, form.vatRate, { ...form, [key]: value }, tier);
                        }}
                        className="app-field font-bold tabular-nums"
                      />
                    </div>
                  ))}
                </div>

                {/* Per-Unit Price Cards (All 5 tiers always visible) */}
                <div className="space-y-4">
                  {units.map((unit, index) => {
                    const baseCostPrice = parseFloat(form.costPrice) || 0;
                    const vatRate = parseFloat(form.vatRate) || 0;
                    const unitCostPrice = baseCostPrice * unit.conversionFactor * (1 + vatRate / 100);
                    return (
                      <div key={unit.id} className="rounded-xl border border-current/10 bg-[var(--color-surface-container)] p-4 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-current/10 pb-2.5">
                          <p className="text-sm font-bold flex items-center gap-2">
                            <span className="material-symbols-outlined text-base text-primary" aria-hidden="true">sell</span>
                            <span>أسعار {unit.name || `وحدة ${index + 1}`}</span>
                            <span className="app-muted text-xs font-normal tabular-nums">· {unit.conversionFactor} {baseUnitName}</span>
                          </p>
                          <span className="app-muted text-xs font-semibold tabular-nums">
                            التكلفة شاملة الضريبة · {unitCostPrice.toFixed(2)} ج.م
                          </span>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
                          {[
                            { label: "سعر المستهلك", key: "retailPrice" as const, highlight: false },
                            { label: "سعر نصف الجملة", key: "semiWholesalePrice" as const, highlight: false },
                            { label: "سعر الجملة", key: "wholesalePrice" as const, highlight: false },
                            { label: "سعر سوبر جملة", key: "superWholesalePrice" as const, highlight: false },
                            { label: "سعر كبار العملاء", key: "vipPrice" as const, highlight: true },
                          ].map((tier) => {
                            const salePrice = parseFloat(unit[tier.key]) || 0;
                            const margin = unitCostPrice > 0 ? ((salePrice - unitCostPrice) / unitCostPrice) * 100 : 0;
                            const errorKey = `${tier.key}_${unit.id}`;

                            return (
                              <div
                                key={tier.key}
                                className={`product-price-card rounded-xl p-3.5 space-y-1.5 border bg-[var(--color-surface-container-low)] transition-colors ${
                                  errors.includes(errorKey)
                                    ? "border-red-500"
                                    : tier.highlight
                                      ? "border-primary/40"
                                      : "border-current/10"
                                }`}
                              >
                                <label htmlFor={`price-${unit.id}-${tier.key}`} className={`block text-xs font-bold ${tier.highlight ? "text-primary" : "app-muted"}`}>
                                  {tier.label}
                                </label>
                                <ZeroHintNumberInput
                                  id={`price-${unit.id}-${tier.key}`}
                                  value={unit[tier.key]}
                                  onChange={(e) => {
                                    updateUnit(unit.id, tier.key, e.target.value);
                                    if (errors.includes(errorKey)) setErrors(errors.filter(err => err !== errorKey));
                                  }}
                                  step="0.01"
                                  className={`w-full bg-transparent border-none p-0 focus:ring-0 text-2xl font-bold tabular-nums ${
                                    tier.highlight ? "text-primary" : ""
                                  }`}
                                />
                                <div className={`text-[11px] flex items-center gap-1 font-semibold tabular-nums ${margin >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                                  <span className="material-symbols-outlined text-xs" aria-hidden="true">
                                    {margin >= 0 ? "trending_up" : "trending_down"}
                                  </span>
                                  <span>{margin < 0 ? "خسارة" : "هامش ربح"} {Math.abs(margin).toFixed(1)}%</span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          )}
        </div>

        {/* Solid Sticky Footer */}
        <footer className="px-5 py-4 sm:px-8 bg-[var(--color-surface-container-lowest)] border-t border-current/10 flex flex-wrap items-center justify-between gap-3 sticky bottom-0 z-10 shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            {onDelete && (
              <button
                type="button"
                onClick={() => onDelete()}
                className="app-secondary-button !border-red-500/30 text-red-400 hover:!bg-red-500/10"
                title="حذف المنتج"
              >
                <span className="material-symbols-outlined text-lg" aria-hidden="true">delete</span>
                <span>{approvalRequired ? "طلب حذف المنتج" : "حذف المنتج"}</span>
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 mr-auto">
            <button
              type="button"
              onClick={onClose}
              className="app-secondary-button"
            >
              إلغاء
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving || isLoading}
              className="app-primary-button min-w-36"
            >
              <span className="material-symbols-outlined text-lg" aria-hidden="true">
                {isSaving ? "sync" : "check_circle"}
              </span>
              <span>{isSaving ? "جاري الحفظ..." : approvalRequired ? "إرسال التعديل للمدير" : "حفظ التعديلات"}</span>
            </button>
          </div>
        </footer>
      </aside>

      {/* Quantity Adjustment Dialog */}
      {editingQuantity && (
        <StockQuantityDialog
          productId={productId}
          unit={baseUnitName}
          approvalRequired={approvalRequired}
          onClose={() => setEditingQuantity(false)}
          onSuccess={() => {
            onSuccess();
            if (!approvalRequired) {
              void fetchApi(`/products/${productId}`)
                .then(product => setUnits(previous => previous.map(unit => unit.isBase ? { ...unit, stock: Number(product.current_stock || 0) } : unit)))
                .catch(() => notifyError("تم تعديل الكمية، لكن تعذر تحديث الرصيد المعروض"));
            }
          }}
        />
      )}

      {/* New Unit Dialog */}
      {showNewUnitDialog && (
        <div className="motion-overlay fixed inset-0 bg-black/80 backdrop-blur-sm z-[115] flex items-center justify-center p-4" dir="rtl" role="dialog" aria-modal="true" aria-label="إضافة وحدة جديدة بالكامل">
          <div className="motion-dialog app-dialog-surface bg-[var(--color-surface-container-low)] rounded-3xl border border-current/15 p-6 sm:p-8 w-full max-w-md shadow-2xl">
            <h3 className="text-xl font-bold mb-5">إضافة وحدة جديدة بالكامل</h3>
            <div className="space-y-4">
              <div>
                <label htmlFor="new-global-unit-name" className="block text-sm font-bold mb-2">اسم الوحدة</label>
                <input
                  id="new-global-unit-name"
                  type="text"
                  value={newGlobalUnit.name}
                  onChange={(e) => setNewGlobalUnit({ ...newGlobalUnit, name: e.target.value })}
                  placeholder="اسم الوحدة"
                  className="app-field"
                />
              </div>
              <div>
                <label htmlFor="new-global-unit-factor" className="block text-sm font-bold mb-2">معامل التحويل · عدد القطع في الوحدة</label>
                <ZeroHintNumberInput
                  id="new-global-unit-factor"
                  value={newGlobalUnit.conversion_factor || ""}
                  onChange={(e) => setNewGlobalUnit({ ...newGlobalUnit, conversion_factor: parseFloat(e.target.value) || 1 })}
                  placeholder="عدد القطع"
                  className="app-field tabular-nums"
                />
              </div>
            </div>
            <div className="flex gap-3 mt-7">
              <button
                type="button"
                onClick={handleCreateGlobalUnit}
                className="app-primary-button flex-1"
              >
                إضافة وحفظ
              </button>
              <button
                type="button"
                onClick={() => setShowNewUnitDialog(false)}
                className="app-secondary-button"
              >
                إلغاء
              </button>
            </div>
          </div>
        </div>
      )}
    </>,
    document.body
  );
}
