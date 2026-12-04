import test from "node:test";
import assert from "node:assert/strict";
import { buildWriteTools, WRITE_OPERATIONS } from "../src/writes.ts";
import { getWriteState } from "../../../src/lib/write-state.ts";

const ALL = "store_v2_products store_v2_marketing store_v2_orders";

function setup({ scopes = ALL, putError, getError } = {}) {
  const store = { product: { name: "Red Mug", price: 20, sale_price: 0, inventory_level: 5, is_visible: true } };
  const writes = [];
  const audit = [];
  const rows = new Map();
  const write = (method) => async (path, options) => {
    writes.push({ method, path, body: options.body });
    return putError ? { error: putError } : { data: { data: { id: 1 } } };
  };
  const client = {
    GET: async (path) => {
      if (getError) return { error: getError };
      if (path === "/coupons") return { data: [{ id: 7, name: "Summer", code: "SUMMER", type: "percentage_discount", amount: "25.0000" }] };
      if (path === "/orders/{order_id}") return { data: { id: 9, status_id: 11 } };
      return { data: { data: { ...store.product } } };
    },
    PUT: write("PUT"), POST: write("POST"), DELETE: write("DELETE"),
  };
  const previews = {
    save: (id, op, args, preview) => rows.has(id) || rows.set(id, { key: op + JSON.stringify(args), preview, used: false }),
    claim: (id, op, args) => {
      const row = rows.get(id);
      if (!row || row.key !== op + JSON.stringify(args)) return { state: "none" };
      if (row.used) return { state: "used", outcome: row.outcome ?? null };
      row.used = true;
      return { state: "approved", preview: row.preview };
    },
    finish: (id, outcome) => { if (rows.has(id)) rows.get(id).outcome = outcome; },
  };
  const bc = { products: client, marketing: client, orders: client };
  const tools = buildWriteTools(bc, scopes, previews, (e) => audit.push(e));
  return { store, writes, audit, rows, tools, client };
}

const call = { toolCallId: "call-1", messages: [] };
const price = { product_id: 1, price: 15 };

test("every write tool is held for approval and has no argument that approves it", async () => {
  const samples = {
    createCoupon: { name: "A", code: "A", type: "percentage_discount", amount: "25", enabled: true },
    deleteCoupon: { coupon_id: 7 },
    updateProductInventory: { product_id: 1, inventory_level: 2 },
    setProductVisibility: { product_id: 1, is_visible: false },
    updateProductPrice: price,
    createProduct: { name: "A", type: "physical", weight: 0, price: 1, is_visible: true },
    updateOrderStatus: { order_id: 9, status_id: 2 },
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(WRITE_OPERATIONS).sort());
  for (const [name, args] of Object.entries(samples)) {
    const { tools, writes } = setup();
    assert.equal(await tools[name].needsApproval(args, call), true, name);
    const parsed = tools[name].inputSchema.parse({ ...args, confirmed: true });
    assert.equal("confirmed" in parsed, false, name);
    assert.deepEqual(writes, [], `${name} wrote before approval`);
  }
});

test("a call that skipped the approval step writes nothing", async () => {
  const { tools, writes } = setup();
  const out = await tools.updateProductPrice.execute({ ...price, confirmed: true }, call);
  assert.equal(out.status, "refused");
  assert.deepEqual(writes, []);
});

test("an approved change writes once, shows both values, and is audited", async () => {
  const { tools, writes, audit, rows } = setup();
  await tools.updateProductPrice.needsApproval(price, call);
  assert.deepEqual(rows.get("call-1").preview.rows, [{ label: "Price", before: "20.00", after: "15.00" }]);
  assert.equal((await tools.updateProductPrice.execute(price, call)).status, "applied");
  assert.deepEqual(writes, [{ method: "PUT", path: "/catalog/products/{product_id}", body: { price: 15 } }]);
  assert.equal(audit.length, 1);
  assert.equal((await tools.updateProductPrice.execute(price, call)).status, "applied", "a replay reports the recorded result");
  assert.equal(writes.length, 1, "a replay does not write again");
});

test("a replay with no recorded result says it is unknown, never that nothing changed", async () => {
  const { tools, rows, writes } = setup();
  await tools.updateProductPrice.needsApproval(price, call);
  rows.get(call.toolCallId).used = true;
  const outcome = await tools.updateProductPrice.execute(price, call);
  assert.equal(outcome.status, "failed");
  assert.doesNotMatch(outcome.message, /nothing was changed/i);
  assert.deepEqual(writes, []);
});

test("different arguments do not inherit an approval", async () => {
  const { tools, writes } = setup();
  await tools.updateProductPrice.needsApproval(price, call);
  assert.equal((await tools.updateProductPrice.execute({ product_id: 1, price: 1 }, call)).status, "refused");
  assert.deepEqual(writes, []);
});

test("a value that moved after the card was shown is refused", async () => {
  const { tools, store, writes } = setup();
  await tools.updateProductPrice.needsApproval(price, call);
  store.product.price = 30;
  assert.equal((await tools.updateProductPrice.execute(price, call)).status, "refused");
  assert.deepEqual(writes, []);
});

test("a store error is reported as not confirmed, and audited", async () => {
  const { tools, audit } = setup({ putError: { title: "Server error" } });
  await tools.updateProductPrice.needsApproval(price, call);
  assert.equal((await tools.updateProductPrice.execute(price, call)).status, "failed");
  assert.equal(audit[0].result.status, "failed");
});

test("when the current values cannot be read, there is no card and no write", async () => {
  const { tools, writes } = setup({ getError: { title: "Not found" } });
  assert.equal(await tools.updateProductPrice.needsApproval(price, call), false);
  const out = await tools.updateProductPrice.execute(price, call);
  assert.equal(out.status, "refused");
  assert.match(out.message, /Couldn't read/);
  assert.deepEqual(writes, []);
});

test("tools outside the store token's scope are not offered", () => {
  assert.deepEqual(Object.keys(setup({ scopes: "store_v2_orders" }).tools), ["updateOrderStatus"]);
});

test("deleting a coupon names it and says it cannot be undone", async () => {
  const { tools, rows } = setup();
  await tools.deleteCoupon.needsApproval({ coupon_id: 7 }, call);
  const { preview } = rows.get("call-1");
  assert.equal(preview.title, "Delete coupon SUMMER");
  assert.equal(preview.irreversible, true);
  assert.equal(preview.rows[1].before, "25% off");
});

test("the card only says a change was made when the store confirmed it", () => {
  const state = (s, output, input) => getWriteState({ state: s, output, input });
  assert.equal(state("output-available", { status: "applied" }), "applied");
  assert.equal(state("output-available", { status: "refused" }), "refused");
  assert.equal(state("output-available", { status: "failed" }), "failed");
  assert.equal(state("approval-requested"), "waiting");
  assert.equal(state("approval-responded"), "running");
  assert.equal(getWriteState({ state: "approval-responded", approval: { approved: false } }), "declined");
  assert.equal(state("output-denied"), "declined");
  assert.equal(state("output-error"), "unknown");
  assert.equal(state("input-available"), "preparing");
  // Saved chats from before the server held writes.
  assert.equal(state("output-available", { status: "preview" }, { confirmed: false }), "preview-only");
  assert.equal(state("output-available", { id: 4 }, { confirmed: true }), "applied");
  assert.equal(state("output-available", { id: 4 }, {}), "unknown");
});
