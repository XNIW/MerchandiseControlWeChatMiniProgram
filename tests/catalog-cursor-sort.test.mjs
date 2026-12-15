import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { applyCatalogPageData } = require("../dist-test/tests/fakes.js");
const { AuthContractError } = require("../dist-test/miniprogram/lib/contracts.js");
const shop = "10000000-0000-4000-8000-000000000001";
for (const [sortIndex, sort, empty] of [
  [0, "updated_desc", false],
  [1, "name_asc", false],
  [2, "barcode_asc", false],
  [1, "name_asc", true],
]) {
  test(`catalog pagination sends only the cursor matching ${sort}${empty ? " with empty text" : ""}`, async () => {
    let definition;
    const calls = [];
    const rows = Array.from({ length: 101 }, (_, n) => ({
      product_id: `20000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
      barcode: String(n + 1),
      product_name: String(n + 1),
      updated_at: "2026-09-28T12:00:00.123456+00:00",
      cursor_text: sortIndex === 0 ? null : empty ? "" : String(n + 1),
      primary_image_version_id: null,
      retail_price: 1234.567,
    }));
    const previous = { getApp: globalThis.getApp, Page: globalThis.Page };
    globalThis.getApp = () => ({
      activeShop: { shop_id: shop },
      featureReady: true,
      locale: "en",
      sessionStore: { load: () => ({ accountFingerprint: "a".repeat(64) }) },
      sensitiveCaches: { generation: 1, register() {} },
      salesClient: {
        async catalogPage(id, options) {
          assert.equal(id, shop);
          calls.push(options);
          if (
            options.cursorId &&
            (sortIndex === 0
              ? !options.cursorAt || options.cursorText !== undefined
              : typeof options.cursorText !== "string" || options.cursorAt !== undefined)
          ) {
            throw new AuthContractError("validation_failed");
          }
          const start = options.cursorId
            ? rows.findIndex((r) => r.product_id === options.cursorId) + 1
            : 0;
          return rows.slice(start, start + options.limit);
        },
      },
    });
    globalThis.Page = (value) => {
      definition = value;
    };
    try {
      const file = require.resolve("../dist-test/miniprogram/pages/database/index.js");
      delete require.cache[file];
      require(file);
      const page = { ...definition, data: { ...structuredClone(definition.data), sortIndex } };
      page.setData = (values) => applyCatalogPageData(page.data, values);
      await page.refresh(true);
      await page.refresh(false);
      await page.refresh(false);
      assert.equal(page.data.errorMessage, "");
      assert.deepEqual(
        page.data.products.map((r) => r.product_id),
        rows.map((r) => r.product_id),
      );
      assert.equal(calls.length, 3);
      assert.equal(calls[1].cursorId, rows[49].product_id);
      assert.equal(calls[2].cursorId, rows[99].product_id);
      assert.equal(calls[1].sort, sort);
      if (sortIndex === 0) assert.equal(calls[1].cursorAt, rows[49].updated_at);
      else assert.equal(calls[1].cursorText, rows[49].cursor_text);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    }
  });
}

test("catalog keeps 150 rows, reads the current cursor window on delta, and drops other-session cursors", async () => {
  let definition;
  const calls = [];
  const scrolls = [];
  const rows = Array.from({ length: 330 }, (_, index) => ({
    barcode: String(index),
    product_id: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    primary_image_version_id: null,
    product_name: `Product ${index}`,
    retail_price: index,
    updated_at: "2026-09-28T12:00:00.123456+00:00",
  }));
  const previous = { getApp: globalThis.getApp, Page: globalThis.Page, wx: globalThis.wx };
  const sessionStore = { generation: 1, load: () => ({ accountFingerprint: "a".repeat(64) }) };
  globalThis.getApp = () => ({
    activeShop: { shop_id: shop },
    featureReady: true,
    locale: "en",
    sessionStore,
    sensitiveCaches: { generation: 1, register() {} },
    salesClient: {
      async catalogPage(_id, query) {
        calls.push(query);
        const start = query.cursorId
          ? rows.findIndex((r) => r.product_id === query.cursorId) + 1
          : 0;
        return rows.slice(start, start + query.limit);
      },
    },
  });
  globalThis.Page = (page) => {
    definition = page;
  };
  globalThis.wx = { pageScrollTo: (options) => scrolls.push(options.selector) };
  try {
    const path = require.resolve("../dist-test/miniprogram/pages/database/index.js");
    delete require.cache[path];
    require(path);
    const page = { ...definition, data: structuredClone(definition.data) };
    page.setData = (delta) => {
      assert.ok(Object.keys(delta).filter((key) => key.startsWith("products[")).length <= 50);
      applyCatalogPageData(page.data, delta);
      assert.ok(page.data.products.length <= 150);
    };
    const visible = () => page.data.products.map((row) => row.product_id);
    await page.refresh(true);
    await page.refresh(false);
    await page.refresh(false);
    assert.deepEqual(
      visible(),
      rows.slice(0, 150).map((row) => row.product_id),
    );
    await page.refresh(false);
    assert.equal(page.data.canLoadPrevious, true);
    assert.deepEqual(
      visible(),
      rows.slice(150, 200).map((row) => row.product_id),
    );
    rows[199].retail_price = 998;
    const before = calls.length;
    await page.applySync({ kind: "delta", shopId: shop, events: [{ domain: "prices" }] });
    assert.deepEqual(
      calls.slice(before).map((query) => query.cursorId),
      [rows[149].product_id],
    );
    assert.equal(page.data.products[49].retail_price, 998);
    await page.refresh(false, false, true);
    assert.equal(page.data.canLoadPrevious, false);
    assert.deepEqual(
      visible(),
      rows.slice(0, 150).map((row) => row.product_id),
    );
    await page.refresh(false);
    assert.deepEqual(scrolls, ["#catalog-results", "#catalog-results", "#catalog-results"]);
    sessionStore.generation++;
    await page.refresh(false);
    assert.equal(calls.at(-1).cursorId, undefined);
    assert.equal(page.data.canLoadPrevious, false);
    assert.deepEqual(
      visible(),
      rows.slice(0, 50).map((row) => row.product_id),
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("catalog continues after a duplicate-filled page with a changed raw cursor", async () => {
  const previous = { getApp: globalThis.getApp, Page: globalThis.Page };
  let definition;
  const calls = [];
  const rows = Array.from({ length: 60 }, (_, index) => ({
    barcode: String(index),
    cursor_text: String(index).padStart(3, "0"),
    product_id: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    primary_image_version_id: null,
    retail_price: index,
  }));
  const originals = rows.slice(0, 50);
  const moved = originals.map((row) => ({ ...row, cursor_text: `moved-${row.cursor_text}` }));
  const finalRows = rows
    .slice(50)
    .map((row) => ({ ...row, cursor_text: `remaining-${row.cursor_text}` }));
  globalThis.getApp = () => ({
    activeShop: { shop_id: shop },
    featureReady: true,
    locale: "en",
    sessionStore: { generation: 1, load: () => ({ accountFingerprint: "a".repeat(64) }) },
    sensitiveCaches: { generation: 1, register() {} },
    salesClient: {
      async catalogPage(_id, query) {
        calls.push(query.cursorText);
        if (!query.cursorText) return originals;
        if (query.cursorText === originals.at(-1).cursor_text) return moved;
        if (query.cursorText === moved.at(-1).cursor_text) return finalRows;
        return [];
      },
    },
  });
  globalThis.Page = (value) => {
    definition = value;
  };
  try {
    const path = require.resolve("../dist-test/miniprogram/pages/database/index.js");
    delete require.cache[path];
    require(path);
    const page = { ...definition, data: { ...structuredClone(definition.data), sortIndex: 1 } };
    page.setData = (delta) => applyCatalogPageData(page.data, delta);
    await page.refresh(true);
    await page.refresh(false);
    assert.equal(page.data.hasMore, true);
    await page.refresh(false);
    assert.deepEqual(calls, [undefined, originals.at(-1).cursor_text, moved.at(-1).cursor_text]);
    assert.deepEqual(
      page.data.products.map((row) => row.product_id),
      rows.map((row) => row.product_id),
    );
    assert.equal(page.data.hasMore, false);
    await page.applySync({ kind: "reconcile", shopId: shop });
    assert.deepEqual(
      page.data.products.map((row) => row.product_id),
      originals.map((row) => row.product_id),
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("catalog drops previous-account rows before shop discovery and ignores a late authorized shop", async () => {
  const previous = { getApp: globalThis.getApp, Page: globalThis.Page };
  let definition;
  const pending = [];
  const selected = [];
  const queries = [];
  let firstReadFails = false;
  const peer = "10000000-0000-4000-8000-000000000002";
  const product = { product_id: "20000000-0000-4000-8000-000000000003", retail_price: 40 };
  const app = {
    activeShop: { shop_id: shop, currency_code: "CLP" },
    featureReady: true,
    locale: "en",
    pendingCatalogFilter: null,
    sessionStore: { generation: 1, load: () => ({ accountFingerprint: "a".repeat(64) }) },
    sensitiveCaches: { generation: 1, register() {} },
    salesClient: {
      async catalogPage(shopId, query) {
        queries.push({ shopId, categoryId: query.categoryId, supplierId: query.supplierId });
        if (firstReadFails) throw new Error("offline");
        return [product];
      },
      authorizedShops: () => new Promise((resolve) => pending.push(resolve)),
    },
    selectShop: (value) => selected.push(value),
  };
  globalThis.getApp = () => app;
  globalThis.Page = (value) => {
    definition = value;
  };
  try {
    const path = require.resolve("../dist-test/miniprogram/pages/database/index.js");
    delete require.cache[path];
    require(path);
    const page = { ...definition, data: structuredClone(definition.data) };
    page.setData = (delta) => applyCatalogPageData(page.data, delta);
    await page.refresh(true);
    assert.equal(page.data.products[0].product_id, product.product_id);
    assert.equal(page.data.currencyCode, "CLP");
    page.setData({ categoryFilterId: "category-a", supplierFilterId: "supplier-a" });
    await page.refresh(true);
    assert.deepEqual(queries.at(-1), {
      shopId: shop,
      categoryId: "category-a",
      supplierId: "supplier-a",
    });
    app.pendingCatalogFilter = { categoryId: "pending-category-a" };
    app.activeShop = { shop_id: peer, currency_code: "CLP" };
    await page.refresh(true);
    assert.deepEqual(queries.at(-1), {
      shopId: peer,
      categoryId: undefined,
      supplierId: undefined,
    });
    assert.equal(app.pendingCatalogFilter, null);
    assert.equal(page.data.categoryFilterId, "");
    assert.equal(page.data.supplierFilterId, "");
    app.activeShop = null;
    app.sessionStore.generation++;
    const olderDiscovery = page.refresh(true);
    assert.deepEqual(page.data.products, []);
    assert.equal(page.data.currencyCode, "");
    assert.equal(page.data.canLoadPrevious, false);
    app.sessionStore.generation++;
    const currentDiscovery = page.refresh(true);
    assert.equal(pending.length, 2);
    pending[1]([]);
    await currentDiscovery;
    pending[0]([{ shop_id: shop, currency_code: "CLP" }]);
    await olderDiscovery;
    assert.deepEqual(selected, []);
    assert.deepEqual(page.data.products, []);
    assert.equal(page.data.hasMore, false);

    const failedPage = { ...definition, data: structuredClone(definition.data) };
    failedPage.setData = (delta) => applyCatalogPageData(failedPage.data, delta);
    app.activeShop = { shop_id: shop, currency_code: "CLP" };
    app.pendingCatalogFilter = { supplierId: "failed-supplier-a" };
    firstReadFails = true;
    await failedPage.refresh(true);
    assert.equal(failedPage.data.supplierFilterId, "failed-supplier-a");
    firstReadFails = false;
    app.activeShop = { shop_id: peer, currency_code: "CLP" };
    await failedPage.refresh(true);
    assert.deepEqual(queries.at(-1), {
      shopId: peer,
      categoryId: undefined,
      supplierId: undefined,
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
