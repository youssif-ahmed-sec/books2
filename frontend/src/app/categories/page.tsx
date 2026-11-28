"use client";

import { notifyError } from "@/lib/notifications";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useSectionSearchSelection } from "@/lib/useSectionSearchSelection";
import { ProductSelect } from "@/components/ProductSelect";
import { useConfirmAction } from "@/components/ConfirmationProvider";
import { fetchApi } from "@/lib/api";
import { readSectionSnapshot, writeSectionSnapshot } from "@/lib/sectionSnapshot";
import { errorMessage } from "@/lib/errors";
import { useHydrated } from "@/lib/useHydrated";
import BrandsManagement from "@/components/BrandsManagement";

// ─── Schemas ──────────────────────────────────────────────────────────────────
const categorySchema = z.object({
  name_ar: z.string().min(2, "الاسم العربي مطلوب"),
  name_en: z.string(),
});

const subcategorySchema = z.object({
  name_ar: z.string().min(2, "الاسم العربي مطلوب"),
  name_en: z.string(),
  category_id: z.string().min(1, "التصنيف الرئيسي مطلوب"),
});

type CategoryFormValues = z.infer<typeof categorySchema>;
type SubcategoryFormValues = z.infer<typeof subcategorySchema>;

// ─── Types ────────────────────────────────────────────────────────────────────
interface Category {
  id: string;
  name_ar: string;
  name_en: string;
}

interface Subcategory {
  id: string;
  category_id: string;
  name_ar: string;
  name_en: string;
}

// ─── Category Modal ───────────────────────────────────────────────────────────
function CategoryModal({
  mode, existing, onClose, onSuccess
}: {
  mode: "add" | "edit";
  existing?: Category;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const mounted = useHydrated();
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<CategoryFormValues>({
    resolver: zodResolver(categorySchema),
    defaultValues: { name_ar: existing?.name_ar || "", name_en: existing?.name_en || "" },
  });

  const onSubmit = async (data: CategoryFormValues) => {
    try {
      if (mode === "add") {
        await fetchApi("/products/categories", { method: "POST", body: JSON.stringify(data) });
      } else {
        await fetchApi(`/products/categories/${existing!.id}`, { method: "PUT", body: JSON.stringify(data) });
      }
      onSuccess();
      onClose();
    } catch (err) { notifyError(errorMessage(err, "حدث خطأ أثناء الحفظ")); }
  };

  if (!mounted) return null;

  return createPortal(
    <div className="motion-overlay fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4" dir="rtl" role="dialog" aria-modal="true" aria-label={mode === "add" ? "إضافة تصنيف رئيسي" : "تعديل التصنيف"}>
      <div className="motion-dialog app-dialog-surface bg-[var(--color-surface-container-low)] border border-white/10 rounded-3xl p-8 max-w-md w-full relative">
        <button onClick={onClose} className="absolute top-4 left-4 text-on-surface-variant hover:text-white">
          <span className="material-symbols-outlined">close</span>
        </button>
        <h3 className="text-xl font-bold text-white mb-6">{mode === "add" ? "إضافة تصنيف رئيسي" : "تعديل التصنيف"}</h3>
        <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
          <div>
            <label className="text-xs text-on-surface-variant mb-2 block">الاسم العربي *</label>
            <input {...register("name_ar")} placeholder="اسم التصنيف بالعربية" className={`w-full glass rounded-xl px-4 py-3 text-sm text-white bg-transparent border ${errors.name_ar ? "border-red-500/50" : "border-white/10"} focus:outline-none focus:border-primary/50`} />
            {errors.name_ar && <p className="text-red-400 text-xs mt-1">{errors.name_ar.message}</p>}
          </div>
          <div>
            <label className="text-xs text-on-surface-variant mb-2 block">الاسم بالإنجليزية · اختياري</label>
            <input {...register("name_en")} placeholder="اسم التصنيف بالإنجليزية" className={`w-full glass rounded-xl px-4 py-3 text-sm text-white bg-transparent border ${errors.name_en ? "border-red-500/50" : "border-white/10"} focus:outline-none focus:border-primary/50`} />
            {errors.name_en && <p className="text-red-400 text-xs mt-1">{errors.name_en.message}</p>}
          </div>
          <div className="flex gap-3 mt-2">
            <button type="button" onClick={onClose} className="flex-1 glass border border-white/10 text-white font-bold py-3 rounded-xl hover:bg-white/5 transition-all">إلغاء</button>
            <button type="submit" disabled={isSubmitting} className="flex-1 bg-primary text-white font-bold py-3 rounded-xl hover:brightness-110 active:scale-95 transition-all disabled:opacity-50">
              {isSubmitting ? "جاري الحفظ..." : "حفظ"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}

// ─── Subcategory Modal ────────────────────────────────────────────────────────
function SubcategoryModal({
  mode, existing, categories, defaultCategoryId, onClose, onSuccess
}: {
  mode: "add" | "edit";
  existing?: Subcategory;
  categories: Category[];
  defaultCategoryId?: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const mounted = useHydrated();
  const { register, control, handleSubmit, formState: { errors, isSubmitting } } = useForm<SubcategoryFormValues>({
    resolver: zodResolver(subcategorySchema),
    defaultValues: {
      name_ar: existing?.name_ar || "",
      name_en: existing?.name_en || "",
      category_id: existing?.category_id || defaultCategoryId || "",
    },
  });

  const onSubmit = async (data: SubcategoryFormValues) => {
    try {
      if (mode === "add") {
        await fetchApi("/products/subcategories", { method: "POST", body: JSON.stringify(data) });
      } else {
        await fetchApi(`/products/subcategories/${existing!.id}`, { method: "PUT", body: JSON.stringify(data) });
      }
      onSuccess();
      onClose();
    } catch (err) { notifyError(errorMessage(err, "حدث خطأ أثناء الحفظ")); }
  };

  if (!mounted) return null;

  return createPortal(
    <div className="motion-overlay fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4" dir="rtl" role="dialog" aria-modal="true" aria-label={mode === "add" ? "إضافة تصنيف فرعي" : "تعديل التصنيف الفرعي"}>
      <div className="motion-dialog app-dialog-surface bg-[var(--color-surface-container-low)] border border-white/10 rounded-3xl p-8 max-w-md w-full relative">
        <button type="button" aria-label="إغلاق" onClick={onClose} className="absolute top-4 left-4 text-on-surface-variant hover:text-white">
          <span className="material-symbols-outlined">close</span>
        </button>
        <h3 className="text-xl font-bold text-white mb-6">{mode === "add" ? "إضافة تصنيف فرعي" : "تعديل التصنيف الفرعي"}</h3>
        <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
          <div>
            <label className="text-xs text-on-surface-variant mb-2 block">التصنيف الرئيسي *</label>
            <Controller control={control} name="category_id" render={({ field }) =>
              <ProductSelect label="التصنيف الرئيسي" value={field.value || ""} onChange={field.onChange}
                placeholder="اختر تصنيف رئيسي" invalid={!!errors.category_id}
                options={categories.map(category => ({ value: category.id, label: category.name_ar }))} />
            } />
            {errors.category_id && <p className="text-red-400 text-xs mt-1">{errors.category_id.message}</p>}
          </div>
          <div>
            <label className="text-xs text-on-surface-variant mb-2 block">الاسم العربي *</label>
            <input {...register("name_ar")} placeholder="اسم التصنيف الفرعي بالعربية" className={`w-full glass rounded-xl px-4 py-3 text-sm text-white bg-transparent border ${errors.name_ar ? "border-red-500/50" : "border-white/10"} focus:outline-none focus:border-primary/50`} />
            {errors.name_ar && <p className="text-red-400 text-xs mt-1">{errors.name_ar.message}</p>}
          </div>
          <div>
            <label className="text-xs text-on-surface-variant mb-2 block">الاسم بالإنجليزية · اختياري</label>
            <input {...register("name_en")} placeholder="اسم التصنيف الفرعي بالإنجليزية" className={`w-full glass rounded-xl px-4 py-3 text-sm text-white bg-transparent border ${errors.name_en ? "border-red-500/50" : "border-white/10"} focus:outline-none focus:border-primary/50`} />
            {errors.name_en && <p className="text-red-400 text-xs mt-1">{errors.name_en.message}</p>}
          </div>
          <div className="flex gap-3 mt-2">
            <button type="button" onClick={onClose} className="flex-1 glass border border-white/10 text-white font-bold py-3 rounded-xl hover:bg-white/5 transition-all">إلغاء</button>
            <button type="submit" disabled={isSubmitting} className="flex-1 bg-primary text-white font-bold py-3 rounded-xl hover:brightness-110 active:scale-95 transition-all disabled:opacity-50">
              {isSubmitting ? "جاري الحفظ..." : "حفظ"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────
export default function CategoriesPage() {
  const confirmAction = useConfirmAction();
  const [activeTab, setActiveTab] = useState<"categories" | "brands">("categories");
  const [categories, setCategories] = useState<Category[]>(() => readSectionSnapshot<{ categories: Category[] }>("categories")?.categories || []);
  const [subcategories, setSubcategories] = useState<Subcategory[]>(() => readSectionSnapshot<{ subcategories: Subcategory[] }>("categories")?.subcategories || []);
  const [loading, setLoading] = useState(() => !readSectionSnapshot("categories"));
  const [expandedCats, setExpandedCats] = useState<Set<string>>(new Set());
  useSectionSearchSelection(id => {
    setActiveTab("categories");
    const parent = subcategories.find(item => item.id === id)?.category_id;
    if (parent) setExpandedCats(current => new Set(current).add(parent));
  });
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("focus");
    const parent = subcategories.find(item => item.id === id)?.category_id;
    if (!parent) return;
    const timer = window.setTimeout(() => setExpandedCats(current => new Set(current).add(parent)), 0);
    return () => window.clearTimeout(timer);
  }, [subcategories]);

  // Modal state
  const [catModal, setCatModal] = useState<{ mode: "add" | "edit"; existing?: Category } | null>(null);
  const [subModal, setSubModal] = useState<{ mode: "add" | "edit"; existing?: Subcategory; defaultCatId?: string } | null>(null);

  const loadAll = async () => {
    if (!readSectionSnapshot("categories")) setLoading(true);
    try {
      const [cats, subs] = await Promise.all([
        fetchApi("/products/categories"),
        fetchApi("/products/subcategories"),
      ]);
      setCategories(cats);
      setSubcategories(subs);
      writeSectionSnapshot("categories", { categories: cats, subcategories: subs });
      // Auto-expand all categories
      setExpandedCats(new Set(cats.map((c: Category) => c.id)));
    } catch (error) {
      notifyError(errorMessage(error, "تعذر تحميل التصنيفات"));
    } finally { setLoading(false); }
  };

  useEffect(() => {
    Promise.all([fetchApi("/products/categories"), fetchApi("/products/subcategories")])
      .then(([cats, subs]) => {
        setCategories(cats);
        setSubcategories(subs);
        writeSectionSnapshot("categories", { categories: cats, subcategories: subs });
        setExpandedCats(new Set(cats.map((c: Category) => c.id)));
      })
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  const toggleExpand = (id: string) => {
    setExpandedCats(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const deleteCategory = async (id: string) => {
    if (!await confirmAction({ title: "حذف التصنيف؟", message: "حذف هذا التصنيف سيؤثر على المنتجات المرتبطة به.", confirmLabel: "حذف التصنيف", tone: "danger" })) return;
    try {
      await fetchApi(`/products/categories/${id}`, { method: "DELETE" });
      loadAll();
    } catch (err) { notifyError(errorMessage(err, "تعذر حذف التصنيف")); }
  };

  const deleteSubcategory = async (id: string) => {
    if (!await confirmAction({ title: "حذف التصنيف الفرعي؟", message: "سيُزال هذا التصنيف الفرعي من القائمة.", confirmLabel: "حذف التصنيف", tone: "danger" })) return;
    try {
      await fetchApi(`/products/subcategories/${id}`, { method: "DELETE" });
      loadAll();
    } catch (err) { notifyError(errorMessage(err, "تعذر حذف التصنيف الفرعي")); }
  };

  const getSubsForCategory = (catId: string) => subcategories.filter(s => s.category_id === catId);

  return (
    <div className="min-h-screen" dir="rtl">


      <main className="app-main">
        {/* Header */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between mb-8">
          <div>
            <h1 className="app-heading">التصنيفات والعلامات التجارية</h1>
          </div>
          {activeTab === "categories" &&
          <div className="flex flex-wrap gap-3">
            <button onClick={() => setCatModal({ mode: "add" })} className="flex items-center gap-2 glass border border-white/10 text-white font-bold px-5 py-3 rounded-full hover:bg-white/5 transition-all">
              <span className="material-symbols-outlined text-[18px]">add</span>
              تصنيف رئيسي
            </button>
            <button onClick={() => setSubModal({ mode: "add" })} className="flex items-center gap-2 bg-primary text-white font-bold px-5 py-3 rounded-full hover:brightness-110 active:scale-95 transition-all shadow-lg shadow-primary/20">
              <span className="material-symbols-outlined text-[18px]">add</span>
              تصنيف فرعي
            </button>
          </div>}
        </div>

        <div className="app-panel mb-7 inline-flex max-w-full gap-1 rounded-full p-1" role="group" aria-label="أقسام التصنيفات والعلامات التجارية">
          <button type="button" aria-pressed={activeTab === "categories"} className={`rounded-full px-5 py-2.5 text-sm font-bold transition-colors ${activeTab === "categories" ? "bg-primary text-white" : "app-muted hover:text-white"}`} onClick={() => setActiveTab("categories")}>التصنيفات</button>
          <button type="button" aria-pressed={activeTab === "brands"} className={`rounded-full px-5 py-2.5 text-sm font-bold transition-colors ${activeTab === "brands" ? "bg-primary text-white" : "app-muted hover:text-white"}`} onClick={() => setActiveTab("brands")}>العلامات التجارية</button>
        </div>

        {activeTab === "brands" ? <BrandsManagement /> : <>

        {/* Stats */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-8">
          <div className="glass rounded-2xl p-6">
            <div className="flex items-center justify-between gap-4 text-right">
              <div>
                <p className="text-[#e2bfb0]/80 text-sm font-semibold">التصنيفات الرئيسية</p>
                {loading ? <span className="app-skeleton mt-2 h-7 w-14" role="status" aria-label="جاري تحميل عدد التصنيفات الرئيسية" /> : <p className="text-2xl font-bold text-primary">{categories.length}</p>}
              </div>
              <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center">
                <span className="material-symbols-outlined text-primary">category</span>
              </div>
            </div>
          </div>
          <div className="glass rounded-2xl p-6">
            <div className="flex items-center justify-between gap-4 text-right">
              <div>
                <p className="text-[#e2bfb0]/80 text-sm font-semibold">التصنيفات الفرعية</p>
                {loading ? <span className="app-skeleton mt-2 h-7 w-14" role="status" aria-label="جاري تحميل عدد التصنيفات الفرعية" /> : <p className="text-2xl font-bold text-white">{subcategories.length}</p>}
              </div>
              <div className="w-12 h-12 rounded-2xl bg-white/5 flex items-center justify-center">
                <span className="material-symbols-outlined text-on-surface-variant">subdirectory_arrow_right</span>
              </div>
            </div>
          </div>
        </div>

        {/* Tree */}
        {loading ? (
          <div className="space-y-4" role="status" aria-label="جاري تحميل التصنيفات"><span className="sr-only">جاري تحميل التصنيفات</span>{[0, 1, 2].map(index => <div key={index} aria-hidden="true" className="glass flex items-center gap-4 rounded-2xl p-6"><span className="app-skeleton h-10 w-10 rounded-xl" /><span className="app-skeleton h-5 w-40 max-w-[60%]" /><span className="app-skeleton mr-auto h-5 w-12" /></div>)}</div>
        ) : categories.length === 0 ? (
          <div className="glass rounded-2xl p-16 text-center text-on-surface-variant">
            <span className="material-symbols-outlined text-6xl block mb-4">category</span>
            <p className="font-bold mb-2">لا توجد تصنيفات بعد</p>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {categories.map(cat => {
              const subs = getSubsForCategory(cat.id);
              const isExpanded = expandedCats.has(cat.id);
              return (
                <div key={cat.id} data-search-id={cat.id} className="glass rounded-2xl overflow-hidden hi-fi-shadow">
                  {/* Category Row */}
                  <div className="flex items-center justify-between p-6 border-b border-white/5">
                    <div className="flex items-center gap-4">
                      <button onClick={() => toggleExpand(cat.id)} className="w-8 h-8 rounded-full glass flex items-center justify-center text-on-surface-variant hover:text-white transition-all">
                        <span className="material-symbols-outlined text-[18px]" style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(0)", transition: "transform 0.2s" }}>
                          chevron_right
                        </span>
                      </button>
                      <div className="w-10 h-10 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center flex-shrink-0">
                        <span className="material-symbols-outlined text-primary text-[18px]">folder</span>
                      </div>
                      <div>
                        <p className="font-bold text-white">{cat.name_ar}</p>
                        <p className="text-xs text-on-surface-variant">{cat.name_en ? `${cat.name_en} · ` : ""}{subs.length} تصنيف فرعي</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button onClick={() => setSubModal({ mode: "add", defaultCatId: cat.id })} className="flex items-center gap-1 px-3 py-1.5 glass rounded-full text-xs font-bold text-[#e2bfb0]/80 hover:text-primary transition-all border border-white/5 hover:border-primary/30">
                        <span className="material-symbols-outlined text-[14px]">add</span>
                        فرعي
                      </button>
                      <button onClick={() => setCatModal({ mode: "edit", existing: cat })} className="w-8 h-8 rounded-full glass flex items-center justify-center text-on-surface-variant hover:text-primary transition-all">
                        <span className="material-symbols-outlined text-[16px]">edit</span>
                      </button>
                      <button onClick={() => deleteCategory(cat.id)} className="w-8 h-8 rounded-full glass flex items-center justify-center text-on-surface-variant hover:text-[#ffb4ab] transition-all">
                        <span className="material-symbols-outlined text-[16px]">delete</span>
                      </button>
                    </div>
                  </div>

                  {/* Subcategories */}
                  {isExpanded && (
                    <div className="bg-white/2">
                      {subs.length === 0 ? (
                        <div className="px-8 py-5 text-xs text-on-surface-variant flex items-center gap-2">
                          <span className="material-symbols-outlined text-[14px]">subdirectory_arrow_right</span>
                          لا توجد تصنيفات فرعية — اضغط &quot;فرعي&quot; لإضافة واحدة
                        </div>
                      ) : subs.map((sub, idx) => (
                        <div key={sub.id} data-search-id={sub.id} className={`flex items-center justify-between px-8 py-4 ${idx < subs.length - 1 ? "border-b border-white/5" : ""}`}>
                          <div className="flex items-center gap-4">
                            <div className="w-5 flex justify-center">
                              <div className="w-px h-4 bg-white/10" />
                            </div>
                            <span className="material-symbols-outlined text-on-surface-variant text-[14px]">subdirectory_arrow_right</span>
                            <div className="w-8 h-8 rounded-xl bg-white/5 flex items-center justify-center">
                              <span className="material-symbols-outlined text-on-surface-variant text-[14px]">folder_open</span>
                            </div>
                            <div>
                              <p className="text-sm font-bold text-[#e2bfb0]/90">{sub.name_ar}</p>
                              {sub.name_en && <p className="text-[10px] text-on-surface-variant">{sub.name_en}</p>}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <button onClick={() => setSubModal({ mode: "edit", existing: sub })} className="w-7 h-7 rounded-full glass flex items-center justify-center text-on-surface-variant hover:text-primary transition-all">
                              <span className="material-symbols-outlined text-[14px]">edit</span>
                            </button>
                            <button onClick={() => deleteSubcategory(sub.id)} className="w-7 h-7 rounded-full glass flex items-center justify-center text-on-surface-variant hover:text-[#ffb4ab] transition-all">
                              <span className="material-symbols-outlined text-[14px]">delete</span>
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        </>}
      </main>

      {/* Category Modal */}
      {catModal && (
        <CategoryModal
          mode={catModal.mode}
          existing={catModal.existing}
          onClose={() => setCatModal(null)}
          onSuccess={loadAll}
        />
      )}

      {/* Subcategory Modal */}
      {subModal && (
        <SubcategoryModal
          mode={subModal.mode}
          existing={subModal.existing}
          categories={categories}
          defaultCategoryId={subModal.defaultCatId}
          onClose={() => setSubModal(null)}
          onSuccess={loadAll}
        />
      )}
    </div>
  );
}
