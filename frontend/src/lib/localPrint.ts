import { fetchApi } from "@/lib/api";
import { playUiSound } from "@/lib/uiSounds";

export type LocalPrintType = "customer" | "barcode" | "invoice" | "stock_receipt" | "sales_return" | "purchase_document";

interface OrderDocument {
  id: string;
  public_number: number;
  created_at: string;
  status: string;
  customer_name?: string | null;
  customer_phone?: string | null;
  customer_address?: string | null;
  employee_name?: string | null;
  amount_received?: number;
  received_method?: string | null;
  expected_collection_method?: string | null;
  next_due_date?: string | null;
  source?: string | null;
  total_amount: number;
  discount_amount: number;
  discount_percent?: number | null;
  wallet_fee_amount?: number;
  shipping_cost: number;
  tax_amount: number;
  payment_method: string;
  corrected_invoice_id?: string | null;
  net_total?: number;
  after_return?: { subtotal: number; discount_amount: number; tax_amount: number; amount_received: number | null; remaining_amount: number | null } | null;
  items: Array<{ product_name: string; unit_name?: string; price_level: string; quantity_requested: number; unit_price: number; returned_quantity?: number }>;
}

// Older print agents display the wall clock in the ISO value without converting offsets.
export function cairoPrintTimestamp(value: unknown): unknown {
  if (typeof value !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return value;
  const instant = new Date(value);
  if (Number.isNaN(instant.valueOf())) return value;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" }).formatToParts(instant);
  const part = (name: string) => parts.find(item => item.type === name)?.value || "";
  const offset = part("timeZoneName").replace("GMT", "") || "+00:00";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}:${part("second")}${offset}`;
}

export async function sendLocalPrint(order: Record<string, unknown>, receiptType: LocalPrintType): Promise<void> {
  let response: Response;
  try {
    response = await fetch("http://127.0.0.1:8199/api/print", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ order: { ...order, ...(order.created_at ? { created_at: cairoPrintTimestamp(order.created_at) } : {}) }, receipt_type: receiptType }),
    });
  } catch {
    playUiSound("printSubmissionFailure");
    throw new Error("تعذر الاتصال بتطبيق الطباعة المحلي. تأكد أنه يعمل على هذا الجهاز.");
  }
  if (!response.ok) {
    playUiSound("printSubmissionFailure");
    const printerLabel = receiptType === "barcode" ? "طابعة الباركود" : "طابعة الفواتير";
    if (response.status === 409) {
      const detail = await response.json().then(body => String(body.detail || "")).catch(() => "");
      if (detail === "Configured printer is unavailable") throw new Error(`${printerLabel} المحفوظة غير متاحة. تأكد من توصيلها وتشغيلها.`);
      throw new Error(`اختر ${printerLabel} داخل تطبيق الطباعة المحلي أولًا.`);
    }
    if (response.status === 422) throw new Error("بيانات الباركود غير صالحة للطباعة. راجع الكود وعدد الملصقات.");
    if (response.status === 403) throw new Error("تطبيق الطباعة لا يسمح بالاتصال من عنوان هذه الصفحة. راجع إعدادات الربط.");
    throw new Error("تعذر إرسال المهمة لتطبيق الطباعة. حاول مرة أخرى.");
  }
}

export async function printOrderInvoice(orderId: string): Promise<void> {
  const loadOrder = async (id: string) => await fetchApi(`/orders/${encodeURIComponent(id)}/quotation`) as OrderDocument;
  let order = await loadOrder(orderId);
  const visited = new Set<string>();
  while (order.corrected_invoice_id) {
    visited.add(order.id);
    if (visited.has(order.corrected_invoice_id)) throw new Error("تعذر تحديد الفاتورة المصححة.");
    order = await loadOrder(order.corrected_invoice_id);
  }
  if (!["Delivered", "Closed", "Returned", "Exchange"].includes(order.status)) {
    throw new Error("الفاتورة متاحة بعد تسليم الطلب فقط.");
  }
  if (order.items.length && order.items.every(item => Number(item.returned_quantity || 0) >= Number(item.quantity_requested))) {
    throw new Error("تم استرجاع جميع أصناف الفاتورة بالكامل؛ اطبع إيصال الاسترجاع من قسم المرتجعات.");
  }
  const afterReturn = order.after_return;
  const cart = order.items.map(item => ({
    name: item.product_name,
    unit: item.unit_name,
    price_level: item.price_level,
    qty: afterReturn
      ? Math.round((Number(item.quantity_requested) - Number(item.returned_quantity || 0)) * 100) / 100
      : item.quantity_requested,
    price: item.unit_price,
  })).filter(item => !afterReturn || item.qty > 0);
  await sendLocalPrint({
    id: order.id,
    order_number: order.public_number,
    created_at: order.created_at,
    customer_name: order.customer_name || "عميل نقدي",
    customer_phone: order.customer_phone,
    customer_address: order.source === "Delivery" ? order.customer_address : null,
    employee_name: order.employee_name,
    operation_type: "sale",
    source: order.source,
    subtotal: afterReturn?.subtotal ?? cart.reduce((sum, item) => sum + Number(item.qty) * Number(item.price), 0),
    discount_amount: afterReturn?.discount_amount ?? order.discount_amount,
    discount_percent: afterReturn ? null : order.discount_percent,
    wallet_fee_amount: order.wallet_fee_amount,
    shipping_cost: order.shipping_cost,
    tax_amount: afterReturn?.tax_amount ?? order.tax_amount,
    total_amount: afterReturn ? order.net_total : order.total_amount,
    payment_method: afterReturn && afterReturn.amount_received === null ? undefined : order.payment_method,
    amount_received: afterReturn ? afterReturn.amount_received : order.amount_received,
    received_method: order.received_method,
    expected_collection_method: order.expected_collection_method,
    next_due_date: order.next_due_date,
    remaining_amount: afterReturn ? afterReturn.remaining_amount : Math.max(0, Number(order.total_amount) - Number(order.amount_received || 0)),
    cart,
  }, "invoice");
}

export async function printSalesReturnReceipt(returnId: string): Promise<void> {
  const receipt = await fetchApi(`/returns/${encodeURIComponent(returnId)}/receipt`) as Record<string, unknown>;
  if (receipt.is_correction) throw new Error("اطبع الفاتورة المصححة من قسم الفواتير؛ إيصال التعديل يحتاج تحديث تطبيق الطباعة.");
  await sendLocalPrint({ ...receipt,
    operation_type: receipt.kind === "EXCHANGE" ? "exchange" : "return",
    order_id: receipt.order_public_number ?? receipt.order_id,
    exchange_order_id: receipt.exchange_order_public_number ?? receipt.exchange_order_id,
  }, "sales_return");
}

export async function printPurchaseDocument(documentId: string): Promise<void> {
  const document = await fetchApi(`/purchase-documents/${encodeURIComponent(documentId)}/print`) as Record<string, unknown>;
  const statuses: Record<string, string> = { REQUESTED: "بانتظار الموافقة", APPROVED: "تمت الموافقة", ORDERED: "تم الطلب",
    PARTIALLY_RECEIVED: "استلام جزئي", RECEIVED: "مكتمل", REJECTED: "مرفوض", CANCELLED: "ملغي" };
  await sendLocalPrint({ ...document, operation_type: "purchase", status: statuses[String(document.status)] || document.status }, "purchase_document");
}

export async function printPurchaseReceipt(documentId: string, receiptId: string): Promise<void> {
  const receipt = await fetchApi(`/purchase-documents/${encodeURIComponent(documentId)}/receipts/${encodeURIComponent(receiptId)}/print`) as Record<string, unknown>;
  await sendLocalPrint({ ...receipt, operation_type: "stock_receipt" }, "stock_receipt");
}
