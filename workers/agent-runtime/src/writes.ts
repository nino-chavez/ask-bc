import { tool } from "ai";
import { z } from "zod";
import type { BcClients } from "./bc/client.js";

/**
 * The write gate.
 *
 * Every store change is held by the host until the merchant clicks Approve on
 * the card. The model can propose a change; it has no argument, tool or phrase
 * that approves one.
 *
 *   model calls updateProductPrice(args)
 *     └─ needsApproval: host reads the current values, stores the preview
 *   merchant clicks Approve  ──► the AI SDK runs execute()
 *     └─ the preview is claimed (once), current values are read again
 *        ├─ they differ from what was approved ──► refused, nothing written
 *        └─ they match ──► the write runs, and the audit row is kept
 *
 * execute() never throws. It returns a WriteOutcome, so the card can say
 * exactly which of these happened.
 */

export interface PreviewRow {
  label: string;
  /** Absent when the change creates something new. */
  before?: string;
  /** Absent when the change removes something. */
  after?: string;
}

export interface WritePreview {
  /** The action in plain words, naming its target. */
  title: string;
  rows: PreviewRow[];
  /** What it takes to reverse this. */
  undo: string;
  /** True when the change cannot simply be set back. */
  irreversible: boolean;
}

export type WriteOutcome =
  | { status: "applied"; preview: WritePreview; result: unknown }
  /** Refused before anything was sent to the store. */
  | { status: "refused"; message: string }
  /** Sent to the store, and the store did not confirm it. */
  | { status: "failed"; message: string };

export interface PreviewStore {
  save(toolCallId: string, operation: string, args: unknown, preview: WritePreview): void;
  /** Use up the approval, so one approval can never run twice. */
  claim(toolCallId: string, operation: string, args: unknown): Claim;
  /** Record what happened, and show it on the card the merchant approved. */
  finish(toolCallId: string, outcome: WriteOutcome): void;
}

export type Claim =
  | { state: "approved"; preview: WritePreview }
  /** Already run. `outcome` is null if the runtime stopped before recording it. */
  | { state: "used"; outcome: WriteOutcome | null }
  | { state: "none" };

export interface AuditEntry {
  tool: string;
  kind?: "read" | "write";
  input: unknown;
  result: unknown;
  timestamp: string;
}

interface WriteOperation<S extends z.ZodType> {
  /** BigCommerce OAuth scope that permits this write. */
  scope: string;
  description: string;
  inputSchema: S;
  preview(bc: BcClients, args: z.infer<S>): Promise<WritePreview>;
  run(bc: BcClients, args: z.infer<S>): Promise<unknown>;
}

function operation<S extends z.ZodType>(op: WriteOperation<S>): WriteOperation<S> {
  return op;
}

/** V3 errors are {title}; V2 errors are [{message}]. The merchant reads this. */
function storeError(error: unknown): string | null {
  const first = (Array.isArray(error) ? error[0] : error) as { title?: unknown; message?: unknown } | null | undefined;
  const text = first?.title ?? first?.message ?? (typeof error === "string" ? error : null);
  return typeof text === "string" && text ? text.slice(0, 200) : null;
}

// openapi-fetch returns {data, error}. DELETE returns no data, so only `error`
// (or a non-2xx response) means failure here.
function unwrap(r: { data?: unknown; error?: unknown; response?: Response }, ctx: string): unknown {
  if (r.error !== undefined || (r.response && !r.response.ok)) {
    throw new Error(`${ctx}: ${storeError(r.error) ?? `error ${r.response?.status ?? "unknown"}`}`);
  }
  return r.data ?? null;
}

const json = { Accept: "application/json", "Content-Type": "application/json" } as const;

const money = (v: unknown) => {
  const n = Number(v);
  return v === null || v === undefined || v === "" || Number.isNaN(n) ? "not set" : n.toFixed(2);
};
// BigCommerce stores "no sale price" as 0.
const salePrice = (v: unknown) => (Number(v) > 0 ? money(v) : "none");
const visibility = (v: unknown) => (v ? "Visible to shoppers" : "Hidden from shoppers");

interface Product {
  name: string;
  price?: number;
  sale_price?: number;
  inventory_level?: number;
  inventory_tracking?: string;
  is_visible?: boolean;
}

async function readProduct(bc: BcClients, product_id: number): Promise<Product> {
  const body = unwrap(
    await bc.products.GET("/catalog/products/{product_id}", {
      params: { path: { product_id }, header: { Accept: "application/json" } },
    }),
    `product ${product_id}`,
  ) as { data?: Product } | null;
  if (!body?.data?.name) throw new Error(`product ${product_id} was not found`);
  return body.data;
}

async function putProduct(bc: BcClients, product_id: number, body: Record<string, unknown>) {
  return unwrap(
    await bc.products.PUT("/catalog/products/{product_id}", {
      params: { path: { product_id }, header: json },
      body: body as never,
    }),
    `product ${product_id}`,
  );
}

const COUPON_TYPES = {
  per_item_discount: (a: string) => `${money(a)} off each item`,
  per_total_discount: (a: string) => `${money(a)} off the order`,
  shipping_discount: (a: string) => `${money(a)} off shipping`,
  free_shipping: () => "Free shipping",
  percentage_discount: (a: string) => `${Number(a)}% off`,
  promotion: (a: string) => `Promotion (${a})`,
} as const;

function couponDiscount(type: unknown, amount: unknown): string {
  const describe = COUPON_TYPES[type as keyof typeof COUPON_TYPES];
  return describe ? describe(String(amount)) : `${type} ${amount}`;
}

function appliesTo(v?: { entity: string; ids: number[] }): string {
  if (!v || (v.entity === "categories" && v.ids.includes(0))) return "Entire store";
  return `${v.entity === "products" ? "Product" : "Category"} ${v.ids.join(", ")}`;
}

// Standard BigCommerce order statuses.
const ORDER_STATUS: Record<number, string> = {
  0: "Incomplete",
  1: "Pending",
  2: "Shipped",
  3: "Partially Shipped",
  4: "Refunded",
  5: "Cancelled",
  6: "Declined",
  7: "Awaiting Payment",
  8: "Awaiting Pickup",
  9: "Awaiting Shipment",
  10: "Completed",
  11: "Awaiting Fulfillment",
  12: "Manual Verification Required",
  13: "Disputed",
  14: "Partially Refunded",
};

export const WRITE_OPERATIONS = {
  createCoupon: operation({
    scope: "store_v2_marketing",
    description: "Propose a new coupon code that shoppers enter at checkout.",
    inputSchema: z.object({
      name: z.string(),
      code: z.string().describe("The code customers enter at checkout"),
      type: z.enum(["per_item_discount", "per_total_discount", "shipping_discount", "free_shipping", "promotion", "percentage_discount"]),
      amount: z.string().describe("Discount amount as a string"),
      min_purchase: z.string().optional(),
      expires: z.string().optional().describe("ISO 8601 expiry date"),
      enabled: z.boolean().default(true),
      max_uses: z.number().int().optional(),
      max_uses_per_customer: z.number().int().optional(),
      applies_to: z.object({ entity: z.enum(["products", "categories"]), ids: z.array(z.number().int()) }).optional(),
    }),
    preview: async (_bc, a) => ({
      title: `Create coupon ${a.code}`,
      rows: [
        { label: "Name", after: a.name },
        { label: "Discount", after: couponDiscount(a.type, a.amount) },
        { label: "Applies to", after: appliesTo(a.applies_to) },
        { label: "Minimum purchase", after: a.min_purchase ? money(a.min_purchase) : "none" },
        { label: "Expires", after: a.expires ?? "never" },
        { label: "Total uses", after: a.max_uses ? String(a.max_uses) : "unlimited" },
        { label: "Uses per customer", after: a.max_uses_per_customer ? String(a.max_uses_per_customer) : "unlimited" },
        { label: "Status", after: a.enabled ? "Active right away" : "Created switched off" },
      ],
      undo: "You can delete the coupon later. Orders that already used it keep the discount.",
      irreversible: false,
    }),
    run: async (bc, a) =>
      unwrap(
        await bc.marketing.POST("/coupons", {
          params: { header: json },
          body: { ...a, applies_to: a.applies_to ?? { entity: "categories", ids: [0] } } as never,
        }),
        `coupon ${a.code}`,
      ),
  }),

  deleteCoupon: operation({
    scope: "store_v2_marketing",
    description: "Propose deleting a coupon by id.",
    inputSchema: z.object({ coupon_id: z.number().int().positive() }),
    preview: async (bc, { coupon_id }) => {
      // V2 has no single-coupon read in the typed client; filter the list by id.
      const list = unwrap(
        await bc.marketing.GET("/coupons", {
          params: { query: { min_id: coupon_id, max_id: coupon_id } as never, header: { Accept: "application/json" } as never },
        }),
        `coupon ${coupon_id}`,
      ) as Array<{ id: number; name: string; code: string; type: string; amount: string }> | null;
      const coupon = Array.isArray(list) ? list.find((c) => c.id === coupon_id) : undefined;
      if (!coupon) throw new Error(`coupon ${coupon_id} was not found`);
      return {
        title: `Delete coupon ${coupon.code}`,
        rows: [
          { label: "Name", before: coupon.name },
          { label: "Discount", before: couponDiscount(coupon.type, coupon.amount) },
        ],
        undo: "This can't be undone. You would have to create the coupon again.",
        irreversible: true,
      };
    },
    run: async (bc, { coupon_id }) =>
      unwrap(
        await bc.marketing.DELETE("/coupons/{id}", {
          params: { path: { id: coupon_id }, header: json },
        }),
        `coupon ${coupon_id}`,
      ),
  }),

  updateProductInventory: operation({
    scope: "store_v2_products",
    description: "Propose a new stock level for a product.",
    inputSchema: z.object({
      product_id: z.number().int().positive(),
      inventory_level: z.number().int().min(0),
    }),
    preview: async (bc, a) => {
      const p = await readProduct(bc, a.product_id);
      return {
        title: `Change stock for ${p.name}`,
        rows: [{ label: "In stock", before: String(p.inventory_level ?? "not set"), after: String(a.inventory_level) }],
        undo: "You can set the old number again.",
        irreversible: false,
      };
    },
    run: (bc, a) => putProduct(bc, a.product_id, { inventory_level: a.inventory_level }),
  }),

  setProductVisibility: operation({
    scope: "store_v2_products",
    description: "Propose showing a product on the storefront or hiding it.",
    inputSchema: z.object({ product_id: z.number().int().positive(), is_visible: z.boolean() }),
    preview: async (bc, a) => {
      const p = await readProduct(bc, a.product_id);
      return {
        title: `${a.is_visible ? "Show" : "Hide"} ${p.name}`,
        rows: [{ label: "Storefront", before: visibility(p.is_visible), after: visibility(a.is_visible) }],
        undo: "You can switch it back.",
        irreversible: false,
      };
    },
    run: (bc, a) => putProduct(bc, a.product_id, { is_visible: a.is_visible }),
  }),

  updateProductPrice: operation({
    scope: "store_v2_products",
    description: "Propose a new price, a new sale price, or both. A sale_price of 0 removes the sale.",
    inputSchema: z
      .object({
        product_id: z.number().int().positive(),
        price: z.number().min(0).optional(),
        sale_price: z.number().min(0).optional(),
      })
      .refine((a) => a.price !== undefined || a.sale_price !== undefined, "Give a price or a sale_price"),
    preview: async (bc, a) => {
      const p = await readProduct(bc, a.product_id);
      const rows: PreviewRow[] = [];
      if (a.price !== undefined) rows.push({ label: "Price", before: money(p.price), after: money(a.price) });
      if (a.sale_price !== undefined) rows.push({ label: "Sale price", before: salePrice(p.sale_price), after: salePrice(a.sale_price) });
      return {
        title: `Change price of ${p.name}`,
        rows,
        undo: "You can set the old price again. Orders placed meanwhile keep the new one.",
        irreversible: false,
      };
    },
    run: (bc, { product_id, price, sale_price }) =>
      putProduct(bc, product_id, {
        ...(price !== undefined ? { price } : {}),
        ...(sale_price !== undefined ? { sale_price } : {}),
      }),
  }),

  createProduct: operation({
    scope: "store_v2_products",
    description: "Propose a new catalog product. Needs a name and a price at minimum.",
    inputSchema: z.object({
      name: z.string(),
      type: z.enum(["physical", "digital"]).default("physical"),
      weight: z.number().default(0).describe("Weight in store's weight unit"),
      price: z.number().describe("Base retail price"),
      sale_price: z.number().optional(),
      sku: z.string().optional(),
      description: z.string().optional(),
      categories: z.array(z.number().int()).optional().describe("Category IDs to assign"),
      inventory_level: z.number().int().optional(),
      is_visible: z.boolean().default(true),
    }),
    preview: async (_bc, a) => ({
      title: `Create product ${a.name}`,
      rows: [
        { label: "Price", after: money(a.price) },
        ...(a.sale_price !== undefined ? [{ label: "Sale price", after: salePrice(a.sale_price) }] : []),
        { label: "Type", after: a.type === "digital" ? "Digital" : "Physical" },
        ...(a.type === "physical" ? [{ label: "Weight", after: String(a.weight) }] : []),
        ...(a.sku ? [{ label: "SKU", after: a.sku }] : []),
        ...(a.description ? [{ label: "Description", after: a.description }] : []),
        ...(a.categories?.length ? [{ label: "Category IDs", after: a.categories.join(", ") }] : []),
        ...(a.inventory_level !== undefined ? [{ label: "In stock", after: String(a.inventory_level) }] : []),
        { label: "Storefront", after: visibility(a.is_visible) },
      ],
      undo: "You can hide or delete the product later.",
      irreversible: false,
    }),
    run: async (bc, a) =>
      unwrap(
        await bc.products.POST("/catalog/products", { params: { header: json }, body: a as never }),
        `product ${a.name}`,
      ),
  }),

  updateOrderStatus: operation({
    scope: "store_v2_orders",
    description:
      "Propose a new status for an order. status_id: 2=Shipped, 3=Partially Shipped, 5=Cancelled, 9=Awaiting Shipment, 10=Completed, 11=Awaiting Fulfillment.",
    inputSchema: z.object({
      order_id: z.number().int().positive(),
      status_id: z.number().int().min(0).max(14).describe("New status ID, see description for common values"),
    }),
    preview: async (bc, a) => {
      const order = unwrap(
        await bc.orders.GET("/orders/{order_id}", {
          params: { path: { order_id: a.order_id }, header: json as never },
        }),
        `order ${a.order_id}`,
      ) as { id?: number; status?: string; status_id?: number } | null;
      if (!order?.id) throw new Error(`order ${a.order_id} was not found`);
      return {
        title: `Change status of order #${a.order_id}`,
        rows: [
          {
            label: "Status",
            before: ORDER_STATUS[order.status_id ?? -1] ?? order.status ?? "unknown",
            after: ORDER_STATUS[a.status_id],
          },
        ],
        undo: "You can set the old status again, but an email your store sends for this status can't be unsent.",
        irreversible: true,
      };
    },
    run: async (bc, a) =>
      unwrap(
        await bc.orders.PUT("/orders/{order_id}", {
          params: { path: { order_id: a.order_id }, header: json },
          body: { status_id: a.status_id } as never,
        }),
        `order ${a.order_id}`,
      ),
  }),
} as const;

export type WriteToolName = keyof typeof WRITE_OPERATIONS;

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Build the gated tools the store's token is allowed to use. */
export function buildWriteTools(
  bc: BcClients,
  scopes: string,
  previews: PreviewStore,
  audit: (entry: AuditEntry) => void,
) {
  const granted = scopes.split(/\s+/);
  const allowed = (scope: string) => granted.includes(scope) || granted.includes("store_v2_default");

  return Object.fromEntries(
    Object.entries(WRITE_OPERATIONS)
      .filter(([, op]) => allowed(op.scope))
      .map(([name, definition]) => {
        const op = definition as unknown as WriteOperation<z.ZodType>;
        return [name, gatedTool(name, op, bc, previews, audit)];
      }),
  );
}

function gatedTool(
  name: string,
  op: WriteOperation<z.ZodType>,
  bc: BcClients,
  previews: PreviewStore,
  audit: (entry: AuditEntry) => void,
) {
  const log = (input: unknown, result: unknown) =>
    audit({ tool: name, kind: "write", input, result, timestamp: new Date().toISOString() });

  return tool({
    description: `${op.description} The merchant sees a card with the details and must click Approve before anything changes.`,
    inputSchema: op.inputSchema,

    // Without a preview there is nothing to approve. Returning false sends the
    // call straight to execute(), which refuses any call that has no preview.
    needsApproval: async (args, { toolCallId }) => {
      try {
        previews.save(toolCallId, name, args, await op.preview(bc, args));
        return true;
      } catch {
        return false;
      }
    },

    execute: async (args, { toolCallId }): Promise<WriteOutcome> => {
      const claim = previews.claim(toolCallId, name, args);
      if (claim.state === "used") {
        const outcome: WriteOutcome = claim.outcome ?? {
          status: "failed",
          message: "This change was started, but its result wasn't recorded. Check it in your store before trying again.",
        };
        previews.finish(toolCallId, outcome);
        return outcome;
      }
      const outcome = await run(args, claim.state === "approved" ? claim.preview : null);
      previews.finish(toolCallId, outcome);
      return outcome;
    },
  });

  async function run(args: unknown, approved: WritePreview | null): Promise<WriteOutcome> {
    let current: WritePreview;
    try {
      current = await op.preview(bc, args);
    } catch (err) {
      return { status: "refused", message: `Couldn't read the current details (${reason(err)}). Nothing was changed.` };
    }
    if (!approved) {
      return { status: "refused", message: "This change has no unused approval. Nothing was changed. Ask for it again to get a new card." };
    }
    if (JSON.stringify(current) !== JSON.stringify(approved)) {
      return { status: "refused", message: "The details changed after this card was shown. Nothing was changed. Ask for it again to see the current values." };
    }

    try {
      const result = await op.run(bc, args);
      log(args, { status: "applied", before: approved.rows, result });
      return { status: "applied", preview: approved, result };
    } catch (err) {
      const message = `BigCommerce didn't confirm this change (${reason(err)}). Check it in your store before trying again.`;
      log(args, { status: "failed", before: approved.rows, message });
      return { status: "failed", message };
    }
  }
}
