import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { applyCatalogPageData } = require("../dist-test/tests/fakes.js");
const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function showDetail(page) {
  const load = page.load;
  page.load = async () => {};
  page.onShow();
  page.load = load;
}

test("image confirmations fit native limits in every locale and preserve explicit consent", async () => {
  const { translationsFor } = require("../dist-test/miniprogram/locales/index.js");
  for (const locale of ["en", "es", "it", "zh-Hans"]) {
    for (const action of ["replaceImage", "removeImage"]) {
      for (const confirmed of [false, true]) {
        const { a, p } = fixture("product-detail");
        p.onLoad({ id: id(2) });
        showDetail(p);
        p.data.text = translationsFor(locale);
        p.data.canManageImages = true;
        p.data.product = { primary_image_version_id: id(3) };
        p.load = async () => {};
        a.sensitiveCaches.invalidate = () => {};
        let calls = 0,
          dialogs = 0,
          finish;
        a.imageClient.selectAndReplace = async () => calls++;
        a.imageClient.remove = async () => calls++;
        globalThis.wx.showModal = (options) => {
          dialogs++;
          for (const label of [options.cancelText, options.confirmText]) {
            const width = [...label].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
            assert.ok(width <= 8, `${locale}: ${label} exceeds the native limit`);
          }
          assert.equal(
            options.content,
            p.data.text[action === "replaceImage" ? "replaceImageConfirm" : "removeImageConfirm"],
          );
          return new Promise((resolve) => {
            finish = resolve;
          });
        };
        const event = { currentTarget: { dataset: { source: "album" } } };
        const pending = p[action](event);
        assert.equal(calls, 0);
        await p[action](event);
        assert.equal(dialogs, 1, "double tap must not open a second confirmation");
        finish({ confirm: confirmed });
        await pending;
        assert.equal(calls, confirmed ? 1 : 0);
        assert.equal(p.data.imageBusy, false);
      }
    }
  }
});

test("native image dialog failure releases busy state and performs no mutation", async () => {
  for (const action of ["replaceImage", "removeImage"]) {
    const { a, p } = fixture("product-detail");
    p.onLoad({ id: id(2) });
    showDetail(p);
    p.data.canManageImages = true;
    p.data.product = { primary_image_version_id: id(3) };
    let calls = 0;
    a.imageClient.selectAndReplace = async () => calls++;
    a.imageClient.remove = async () => calls++;
    globalThis.wx.showModal = async () => {
      throw new Error("native dialog unavailable");
    };
    await p[action]({ currentTarget: { dataset: { source: "album" } } });
    assert.equal(calls, 0);
    assert.equal(p.data.imageBusy, false);
    assert.ok(p.data.errorMessage);
  }
});

test("native picker return displays a fresh preview and waits for explicit confirmation", async () => {
  const { a, p } = fixture("product-detail");
  p.onLoad({ id: id(2) });
  showDetail(p);
  p.data.canManageImages = true;
  let finishPreparation, decision;
  a.imageClient.selectAndReplace = async (_s, _p, _source, preview) => {
    await new Promise((resolve) => {
      finishPreparation = resolve;
    });
    decision = await preview({ mainPath: "main", thumbPath: "thumb" });
  };
  p.load = async () => {};
  a.sensitiveCaches.invalidate = () => {};
  const pending = p.replaceImage({ currentTarget: { dataset: { source: "camera" } } });
  p.onHide();
  p.onShow();
  finishPreparation();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.data.imagePreviewUrl, "main");
  assert.equal(p.data.imagePreviewThumb, "thumb");
  assert.equal(decision, undefined);
  p.confirmImagePreview();
  await pending;
  assert.equal(decision, true);
  assert.equal(p.data.imagePreviewUrl, "");
  assert.equal(p.data.imageBusy, false);
});

test("picker results cannot open after unload or a changed account, shop or product", async () => {
  for (const change of ["unload", "account", "shop", "product"]) {
    const { a, p } = fixture("product-detail");
    p.onLoad({ id: id(2) });
    showDetail(p);
    p.data.canManageImages = true;
    let finishPreparation, decision;
    a.imageClient.selectAndReplace = async (_s, _p, _source, preview) => {
      await new Promise((resolve) => {
        finishPreparation = resolve;
      });
      decision = await preview({ mainPath: "main", thumbPath: "thumb" });
    };
    const pending = p.replaceImage({ currentTarget: { dataset: { source: "album" } } });
    p.onHide();
    if (change === "unload") p.onUnload();
    else {
      if (change === "account") a.sessionStore.generation++;
      if (change === "shop") a.activeShop = { shop_id: id(3) };
      if (change === "product") p.productId = id(4);
      showDetail(p);
    }
    finishPreparation();
    await pending;
    assert.equal(decision, false, change);
    assert.equal(p.data.imagePreviewUrl, "", change);
  }
});

test("a displayed preview cannot authorize upload after hide even if already confirmed", async () => {
  for (const confirmBeforeHide of [false, true]) {
    const { a, p } = fixture("product-detail");
    p.onLoad({ id: id(2) });
    showDetail(p);
    p.data.canManageImages = true;
    let decision;
    a.imageClient.selectAndReplace = async (_s, _p, _source, preview) => {
      decision = await preview({ mainPath: "main", thumbPath: "thumb" });
    };
    a.sensitiveCaches.invalidate = () => {};
    p.load = async () => {};
    const pending = p.replaceImage({ currentTarget: { dataset: { source: "camera" } } });
    assert.equal(p.data.imagePreviewUrl, "main");
    if (confirmBeforeHide) p.confirmImagePreview();
    p.onHide();
    p.onShow();
    p.confirmImagePreview();
    await pending;
    assert.equal(decision, false);
    assert.equal(p.data.imagePreviewUrl, "");
    assert.equal(p.data.imageBusy, false);
  }
});

test("thumbnail renewal survives page append but cannot update an unloaded page", async () => {
  for (const unload of [false, true]) {
    const { a, p } = fixture();
    p.data.products = [
      { product_id: id(2), primary_image_version_id: id(102), thumbnail_url: "old" },
    ];
    let finish;
    a.imageClient.readUrls = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = p.imageFailed({
      currentTarget: { dataset: { id: id(2), version: id(102), url: "old" } },
    });
    if (unload) p.onUnload();
    else await p.refresh(false);
    finish({
      items: [
        {
          productId: id(2),
          versionId: id(102),
          variant: "thumb",
          status: "ready",
          signedUrl: "renewed",
          expiresAt: new Date(Date.now() + 300000).toISOString(),
        },
      ],
    });
    await pending;
    assert.equal(p.data.products[0].thumbnail_url, unload ? null : "renewed");
  }
});

test("late image preparation after hide cancels instead of opening a stranded preview", async () => {
  const { a, p } = fixture("product-detail");
  p.onLoad({ id: id(2) });
  showDetail(p);
  p.data.canManageImages = true;
  let complete, decision;
  const {
    ProductImageMutationError,
  } = require("../dist-test/miniprogram/lib/product-image-mutation-client.js");
  a.imageClient.selectAndReplace = async (_s, _p, _source, preview) => {
    await new Promise((r) => {
      complete = r;
    });
    decision = await preview({ mainPath: "main", thumbPath: "thumb" });
    throw new ProductImageMutationError("image_operation_cancelled");
  };
  const pending = p.replaceImage({ currentTarget: { dataset: { source: "album" } } });
  p.onHide();
  complete();
  await new Promise((r) => setImmediate(r));
  assert.equal(p.data.imagePreviewUrl, "");
  assert.equal(decision, false);
  await pending;
  assert.equal(p.data.imageBusy, false);
});

test("new shop context releases busy state after cancelling old preview", async () => {
  const { a, p } = fixture("product-detail");
  p.onLoad({ id: id(2) });
  showDetail(p);
  p.data.canManageImages = true;
  p.context = `1:${id(1)}:${id(2)}`;
  const {
    ProductImageMutationError,
  } = require("../dist-test/miniprogram/lib/product-image-mutation-client.js");
  a.imageClient.selectAndReplace = async (_s, _p, _source, preview) => {
    await preview({ mainPath: "main", thumbPath: "thumb" });
    throw new ProductImageMutationError("image_operation_cancelled");
  };
  const pending = p.replaceImage({ currentTarget: { dataset: { source: "album" } } });
  a.activeShop = { shop_id: id(3) };
  a.salesClient.productDetail = async () => null;
  await p.load();
  await pending;
  assert.equal(p.data.imageBusy, false);
  assert.equal(p.data.imagePreviewUrl, "");
});
function fixture(name = "database", runtime = {}) {
  let definition;
  const a = {
    locale: "en",
    featureReady: true,
    activeShop: { shop_id: id(1), can_read_catalog: true, can_manage_images: true },
    sessionStore: {
      generation: 1,
      load: () => ({ accountFingerprint: "a".repeat(64) }),
      subscribe() {},
    },
    sensitiveCaches: { generation: 1, register() {} },
    salesClient: { catalogPage: async () => [] },
    imageClient: {
      readUrls: async (_shop, refs) => ({
        items: refs.map((ref) => ({
          ...ref,
          status: "ready",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          signedUrl: `https://image.example.test/${ref.productId}`,
        })),
      }),
    },
    ...runtime,
  };
  globalThis.getApp = () => a;
  globalThis.Page = (p) => {
    definition = p;
  };
  globalThis.wx = { setNavigationBarTitle() {} };
  const file = require.resolve(`../dist-test/miniprogram/pages/${name}/index.js`);
  delete require.cache[file];
  require(file);
  const p = { ...definition, data: structuredClone(definition.data) };
  p.setData = (d) => applyCatalogPageData(p.data, d);
  const imageBatches = [];
  const hydrateThumbnails = p.hydrateThumbnails;
  if (hydrateThumbnails) {
    p.hydrateThumbnails = (...args) => {
      const task = hydrateThumbnails.apply(p, args);
      imageBatches.push(task);
      return task;
    };
  }
  return { a, p, imageBatches };
}
test("all 50 page thumbnails survive a smaller reusable URL cache", async () => {
  const { a, p, imageBatches } = fixture();
  a.salesClient.catalogPage = async () =>
    Array.from({ length: 50 }, (_, i) => ({
      product_id: id(i + 2),
      primary_image_version_id: id(i + 102),
      updated_at: "2026-09-25T12:00:00Z",
      retail_price: 1,
    }));
  await p.refresh(true);
  await imageBatches[0];
  assert.equal(p.data.products.filter((r) => r.thumbnail_url).length, 50);
});
test("thumbnail error renews once and ignores a response after shop switch", async () => {
  const { a, p } = fixture();
  const row = { product_id: id(2), primary_image_version_id: id(102), thumbnail_url: "old" };
  p.data.products = [row];
  let calls = 0;
  a.imageClient.readUrls = async () => {
    calls++;
    return {
      items: [
        {
          productId: id(2),
          versionId: id(102),
          variant: "thumb",
          status: "ready",
          signedUrl: "renewed",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      ],
    };
  };
  await p.imageFailed({ currentTarget: { dataset: { id: id(2), version: id(102), url: "old" } } });
  assert.equal(p.data.products[0].thumbnail_url, "renewed");
  await p.imageFailed({
    currentTarget: { dataset: { id: id(2), version: id(102), url: "renewed" } },
  });
  assert.equal(calls, 1);
  assert.equal(p.data.products[0].thumbnail_url, null);
  const other = fixture();
  other.p.data.products = [row];
  let resolve;
  other.a.imageClient.readUrls = () =>
    new Promise((r) => {
      resolve = r;
    });
  const pending = other.p.imageFailed({
    currentTarget: { dataset: { id: id(2), version: id(102), url: "old" } },
  });
  other.a.activeShop = { shop_id: id(3) };
  resolve({
    items: [
      {
        productId: id(2),
        versionId: id(102),
        variant: "thumb",
        status: "ready",
        signedUrl: "late",
      },
    ],
  });
  await pending;
  assert.notEqual(other.p.data.products[0].thumbnail_url, "late");
});
test("detail renews an expired image once and ignores old-version callbacks", async () => {
  const { a, p } = fixture("product-detail");
  p.onLoad({ id: id(2) });
  p.data.product = { product_id: id(2), primary_image_version_id: id(102) };
  p.data.imageUrl = "old";
  let calls = 0;
  a.imageClient.readUrls = async () => {
    calls++;
    return {
      items: [
        {
          productId: id(2),
          versionId: id(102),
          variant: "main",
          status: "ready",
          signedUrl: "renewed",
        },
      ],
    };
  };
  await p.imageFailed({ currentTarget: { dataset: { version: id(102), url: "old" } } });
  assert.equal(p.data.imageUrl, "renewed");
  await p.imageFailed({ currentTarget: { dataset: { version: id(101), url: "renewed" } } });
  assert.equal(calls, 1);
  assert.equal(p.data.imageUrl, "renewed");
  await p.imageFailed({ currentTarget: { dataset: { version: id(102), url: "renewed" } } });
  assert.equal(calls, 1);
  assert.equal(p.data.imageUrl, "");
  assert.equal(p.data.imageReadStatus, "failed");
  await p.retryImageRead();
  assert.equal(calls, 2);
  assert.equal(p.data.imageUrl, "renewed");
});

test("a failed image read offers one explicit retry without reloading the product", async () => {
  const { a, p } = fixture("product-detail");
  p.onLoad({ id: id(2) });
  showDetail(p);
  const ref = { productId: id(2), versionId: id(102), variant: "main" };
  let detailReads = 0;
  a.salesClient.productDetail = async () => {
    detailReads++;
    return {
      product_id: ref.productId,
      primary_image_version_id: ref.versionId,
      retail_price: 12345,
    };
  };
  a.salesClient.priceHistory = async () => [];
  a.imageClient.readUrls = async () => ({ items: [{ ...ref, status: "not_found" }] });
  await p.load();
  assert.equal(p.data.imageReadStatus, "failed");
  assert.equal(p.data.imageUrl, "");

  let resolve,
    retries = 0;
  a.imageClient.readUrls = (shop, refs) => {
    assert.equal(shop, id(1));
    assert.deepEqual(refs, [ref]);
    retries++;
    return new Promise((finish) => {
      resolve = finish;
    });
  };
  const pending = p.retryImageRead();
  await p.retryImageRead();
  assert.equal(retries, 1);
  assert.equal(p.data.imageReadStatus, "loading");
  resolve({ items: [{ ...ref, status: "ready", signedUrl: "renewed" }] });
  await pending;
  assert.equal(detailReads, 1);
  assert.equal(p.data.imageUrl, "renewed");
});

test("a manual image retry cannot apply its URL after the image version or scope changes", async () => {
  for (const change of ["version", "shop", "account", "unload"]) {
    const { a, p } = fixture("product-detail");
    p.onLoad({ id: id(2) });
    showDetail(p);
    const ref = { productId: id(2), versionId: id(102), variant: "main" };
    p.data.product = { product_id: ref.productId, primary_image_version_id: ref.versionId };
    p.data.imageReadStatus = "failed";
    let resolve;
    a.imageClient.readUrls = () =>
      new Promise((finish) => {
        resolve = finish;
      });
    const retry = p.retryImageRead();
    if (change === "version") p.data.product.primary_image_version_id = id(103);
    if (change === "shop") a.activeShop = { shop_id: id(3) };
    if (change === "account") a.sessionStore.generation++;
    if (change === "unload") p.onUnload();
    resolve({ items: [{ ...ref, status: "ready", signedUrl: "stale" }] });
    await retry;
    assert.equal(p.data.imageUrl, "", change);
  }
});

test("an image permission denial is announced without offering another request", async () => {
  const { CatalogMutationContractError } = require("../dist-test/miniprogram/lib/contracts.js");
  const { a, p } = fixture("product-detail");
  p.onLoad({ id: id(2) });
  showDetail(p);
  p.data.product = { product_id: id(2), primary_image_version_id: id(102) };
  let requests = 0;
  a.imageClient.readUrls = async () => {
    requests++;
    throw new CatalogMutationContractError("permission_denied");
  };
  await p.readProductImage();
  assert.equal(p.data.imageReadStatus, "unavailable");
  assert.equal(p.data.imageReadMessage, p.data.text.permissionDenied);
  await p.retryImageRead();
  assert.equal(requests, 1);
});
test("image preview requires explicit confirmation and cancels on page departure", async () => {
  const { a, p } = fixture("product-detail");
  p.onLoad({ id: id(2) });
  showDetail(p);
  p.data.canManageImages = true;
  let confirmed;
  const {
    ProductImageMutationError,
  } = require("../dist-test/miniprogram/lib/product-image-mutation-client.js");
  a.imageClient.selectAndReplace = async (_shop, _product, _source, preview) => {
    confirmed = await preview({ mainPath: "/local/main.jpg", thumbPath: "/local/thumb.jpg" });
    throw new ProductImageMutationError("image_operation_cancelled");
  };
  const pending = p.replaceImage({ currentTarget: { dataset: { source: "camera" } } });
  assert.equal(p.data.imagePreviewUrl, "/local/main.jpg");
  assert.equal(confirmed, undefined);
  p.onHide();
  await pending;
  assert.equal(confirmed, false);
  assert.equal(p.data.imagePreviewUrl, "");
  assert.equal(p.data.imageBusy, false);
});

function deferredImageReply() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function imageRows(count, versionOffset = 1000) {
  return Array.from({ length: count }, (_, index) => ({
    barcode: String(index),
    product_id: id(index + 2),
    primary_image_version_id: id(index + versionOffset),
    retail_price: 1200,
    updated_at: "2026-09-25T12:00:00Z",
  }));
}

function pageImageRows(rows, query) {
  const start = query.cursorId ? rows.findIndex((r) => r.product_id === query.cursorId) + 1 : 0;
  return rows.slice(start, start + query.limit);
}

function imageReply(refs, scope = "ready") {
  return {
    items: refs.map((ref) => ({
      ...ref,
      status: "ready",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      signedUrl: `https://image.example.test/${scope}/${ref.productId}/${ref.versionId}`,
    })),
  };
}

for (const count of [50, 150]) {
  test(`cold ${count}-row catalog publishes data before the delayed first image response`, async () => {
    const { a, p, imageBatches } = fixture();
    const rows = imageRows(count);
    if (count === 150) {
      p.data.products = rows.map((row) => ({
        ...row,
        primary_image_version_id: null,
        retail_price: 1,
        price_text: "1",
        thumbnail_url: null,
      }));
    }
    a.salesClient.catalogPage = async (_shop, query) => pageImageRows(rows, query);
    const delayed = deferredImageReply();
    const imageStarted = deferredImageReply();
    const imageCalls = [];
    const started = performance.now();
    let firstDataAt;
    const setData = p.setData;
    p.setData = (delta) => {
      setData(delta);
      if (firstDataAt === undefined && p.data.products[0]?.retail_price === 1200) {
        firstDataAt = performance.now() - started;
      }
    };
    a.imageClient.readUrls = async (_shop, refs) => {
      imageCalls.push(refs);
      if (imageCalls.length === 1) {
        imageStarted.resolve();
        await delayed.promise;
      }
      return imageReply(refs);
    };
    let coreFinishedAt;
    const pending = p.refresh(true, count === 150).then(() => {
      coreFinishedAt = performance.now() - started;
    });
    await imageStarted.promise;
    // This controlled latency models an arbitrarily slow first image request; content
    // must be readable during it, regardless of how quickly subsequent batches complete.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const usableBeforeImage =
      p.data.products.length === count &&
      p.data.products[0].price_text === "1.200" &&
      !p.data.loading;
    const firstImageReleaseAt = performance.now() - started;
    const coreFinishedBeforeImage = coreFinishedAt !== undefined;
    delayed.resolve();
    await pending;
    await imageBatches[0];
    console.info(
      JSON.stringify({
        witness: "catalog-cold-first-row",
        count,
        firstDataMilliseconds: firstDataAt,
        firstImageReleaseMilliseconds: firstImageReleaseAt,
        coreFinishedMilliseconds: coreFinishedAt,
        coreFinishedBeforeImage,
        usableBeforeImage,
        batches: imageCalls.length,
      }),
    );
    assert.equal(p.data.products.filter((row) => row.thumbnail_url).length, count);
    assert.equal(imageCalls.length, Math.ceil(count / 16));
    assert.equal(usableBeforeImage, true, "catalog data or navigation waited for images");
    assert.equal(coreFinishedBeforeImage, true, "core refresh waited for images");
    assert.ok(
      firstDataAt < firstImageReleaseAt,
      "first readable row arrived after the first image",
    );
  });
}

test("paging can advance during image latency; the new visible window hydrates every still-missing thumbnail", async () => {
  const { a, p, imageBatches } = fixture();
  const rows = imageRows(100);
  a.salesClient.catalogPage = async (_shop, query) => pageImageRows(rows, query);
  const delayed = deferredImageReply();
  const imageStarted = deferredImageReply();
  let calls = 0;
  a.imageClient.readUrls = async (_shop, refs) => {
    calls++;
    if (calls === 1) {
      imageStarted.resolve();
      await delayed.promise;
      return imageReply(refs, "late-previous-sequence");
    }
    return imageReply(refs, "current-window");
  };
  const first = p.refresh(true);
  await imageStarted.promise;
  try {
    assert.equal(p.data.products.length, 50);
    assert.equal(p.data.loading, false);
    assert.equal(p.data.hasMore, true);
    await p.refresh(false);
    await imageBatches[1];
    assert.equal(p.data.products.length, 100);
    assert.equal(new Set(p.data.products.map((row) => row.product_id)).size, 100);
    assert.ok(p.data.products.every((row) => row.thumbnail_url?.includes("current-window")));
  } finally {
    delayed.resolve();
    await first;
    await imageBatches[0];
  }
  assert.ok(p.data.products.every((row) => row.thumbnail_url?.includes("current-window")));
});

test("an empty next page retains the catalog and hydrates images from its visible window", async () => {
  const { a, p, imageBatches } = fixture();
  const rows = imageRows(150);
  p.data.products = rows.map((row) => ({ ...row, thumbnail_url: null }));
  a.salesClient.catalogPage = async (_shop, query) => pageImageRows(rows, query);
  const delayed = deferredImageReply();
  const imageStarted = deferredImageReply();
  let calls = 0;
  a.imageClient.readUrls = async (_shop, refs) => {
    calls++;
    if (calls === 1) {
      imageStarted.resolve();
      await delayed.promise;
      return imageReply(refs, "previous-sequence");
    }
    return imageReply(refs, "retained-window");
  };
  const first = p.refresh(true, true);
  await imageStarted.promise;
  try {
    await p.refresh(false);
    await imageBatches[1];
    assert.equal(p.data.products.length, 150);
    assert.equal(p.data.hasMore, false);
    assert.ok(p.data.products.every((row) => row.thumbnail_url?.includes("retained-window")));
  } finally {
    delayed.resolve();
    await first;
    await imageBatches[0];
  }
  assert.ok(p.data.products.every((row) => row.thumbnail_url?.includes("retained-window")));
});

for (const transition of ["filter", "shop"]) {
  test(`delayed thumbnail response cannot overwrite the new ${transition} window or cache an unrelated URL`, async () => {
    const { a, p, imageBatches } = fixture();
    const oldShop = a.activeShop.shop_id;
    const newShop = id(9999);
    const oldRows = imageRows(3, 1000);
    const newRows = imageRows(3, 2000);
    a.salesClient.catalogPage = async (shopId, query) =>
      transition === "shop"
        ? shopId === oldShop
          ? oldRows
          : newRows
        : query.categoryId
          ? newRows
          : oldRows;
    const delayed = deferredImageReply();
    const imageStarted = deferredImageReply();
    let calls = 0;
    a.imageClient.readUrls = async (_shop, refs) => {
      calls++;
      if (calls === 1) {
        imageStarted.resolve();
        await delayed.promise;
        return imageReply(refs, "old-window");
      }
      const valid = imageReply(refs, "current-window");
      return {
        items: [
          ...valid.items,
          {
            ...valid.items[0],
            versionId: oldRows[0].primary_image_version_id,
            signedUrl: "https://image.example.test/wrong-version",
          },
          {
            ...valid.items[0],
            variant: "main",
            signedUrl: "https://image.example.test/wrong-variant",
          },
        ],
      };
    };
    const first = p.refresh(true);
    await imageStarted.promise;
    try {
      assert.deepEqual(
        p.data.products.map((row) => row.primary_image_version_id),
        oldRows.map((row) => row.primary_image_version_id),
      );
      if (transition === "shop") {
        a.activeShop = { ...a.activeShop, shop_id: newShop };
        a.sensitiveCaches.generation++;
      } else {
        p.data.categoryFilterId = id(8888);
      }
      await p.refresh(true);
      await imageBatches[1];
      assert.deepEqual(
        p.data.products.map((row) => row.primary_image_version_id),
        newRows.map((row) => row.primary_image_version_id),
      );
      assert.ok(p.data.products.every((row) => row.thumbnail_url?.includes("current-window")));
    } finally {
      delayed.resolve();
      await first;
      await imageBatches[0];
    }
    assert.ok(p.data.products.every((row) => row.thumbnail_url?.includes("current-window")));
  });
}

for (const boundary of ["session", "cache", "unload"]) {
  test(`late images remain unassigned when the ${boundary} boundary invalidates a visible catalog`, async () => {
    const { a, p, imageBatches } = fixture();
    a.salesClient.catalogPage = async () => imageRows(3);
    const delayed = deferredImageReply();
    const imageStarted = deferredImageReply();
    a.imageClient.readUrls = async (_shop, refs) => {
      imageStarted.resolve();
      await delayed.promise;
      return imageReply(refs, "invalidated-window");
    };
    const pending = p.refresh(true);
    await imageStarted.promise;
    assert.equal(p.data.products.length, 3);
    if (boundary === "session") a.sessionStore.generation++;
    else if (boundary === "cache") a.sensitiveCaches.generation++;
    else p.onUnload();
    delayed.resolve();
    await pending;
    await imageBatches[0];
    assert.ok(p.data.products.every((row) => row.thumbnail_url === null));
  });
}

test("image service failure leaves native catalog content, prices and paging available", async () => {
  const { a, p, imageBatches } = fixture();
  const rows = imageRows(60);
  a.salesClient.catalogPage = async (_shop, query) => pageImageRows(rows, query);
  const delayed = deferredImageReply();
  const imageStarted = deferredImageReply();
  a.imageClient.readUrls = (_shop, _refs) => {
    imageStarted.resolve();
    return delayed.promise;
  };
  const pending = p.refresh(true);
  await imageStarted.promise;
  try {
    assert.equal(p.data.products.length, 50);
    assert.equal(p.data.products[0].price_text, "1.200");
    assert.equal(p.data.hasMore, true);
    assert.equal(p.data.loading, false);
  } finally {
    delayed.reject(new Error("image unavailable"));
    await pending;
    await imageBatches[0];
  }
  assert.equal(p.data.products.length, 50);
  assert.equal(p.data.hasMore, true);
  assert.equal(p.data.errorMessage, p.data.text.imageManagementUnavailable);
  assert.ok(p.data.products.every((row) => row.thumbnail_url === null));
});

for (const kind of ["reconcile", "delta", "full-recovery"]) {
  test(`${kind} applies catalog and checkpoint independently of a delayed image`, async () => {
    const { FakePlatform } = require("../dist-test/tests/fakes.js");
    const { SessionStore } = require("../dist-test/miniprogram/lib/session-store.js");
    const {
      SensitiveCacheCoordinator,
    } = require("../dist-test/miniprogram/lib/sensitive-cache.js");
    const { HttpClient } = require("../dist-test/miniprogram/lib/http-client.js");
    const { MiniSyncCoordinator } = require("../dist-test/miniprogram/lib/sync-coordinator.js");
    const platform = new FakePlatform();
    const sessionStore = new SessionStore(platform, () => 1_000);
    sessionStore.save(
      {
        accountFingerprint: "a".repeat(64),
        expiresAt: 4_600,
        expiresIn: 3_600,
        sessionToken: "A".repeat(43),
        tokenType: "bearer",
        user: { provider: "custom:wechat" },
      },
      id(100),
    );
    const sensitiveCaches = new SensitiveCacheCoordinator();
    const { a, p, imageBatches } = fixture("database", { sessionStore, sensitiveCaches });
    const shopId = a.activeShop.shop_id;
    const coordinator = new MiniSyncCoordinator(
      new HttpClient("https://admin.example.test", platform),
      sessionStore,
      platform,
      sensitiveCaches,
    );
    const checkpoint = (eventMaxId, requiresReconcile) => ({
      statusCode: 200,
      data: {
        ok: true,
        checkpoint: {
          eventMaxId,
          requiresReconcile,
          scopeKey: "d".repeat(64),
          shopId,
          status: requiresReconcile ? "reconcile" : "ready",
        },
      },
    });
    if (kind !== "reconcile") {
      platform.queuedResponses.push(checkpoint("10", true));
      await coordinator.syncNow(shopId);
    }
    const generation = sensitiveCaches.generation;
    let catalogCacheGeneration;
    a.salesClient.catalogPage = async () => {
      catalogCacheGeneration = sensitiveCaches.generation;
      return imageRows(3);
    };
    const imageStarted = deferredImageReply();
    const releaseImage = deferredImageReply();
    a.imageClient.readUrls = async (_shop, refs) => {
      imageStarted.resolve();
      await releaseImage.promise;
      return imageReply(refs);
    };
    coordinator.subscribe((notification) => p.applySync(notification));
    platform.queuedResponses.push(checkpoint("11", kind === "reconcile"));
    if (kind !== "reconcile") {
      platform.queuedResponses.push({
        statusCode: 200,
        data: {
          ok: true,
          delta: {
            asOfEventMaxId: "11",
            hasMore: false,
            nextAfterId: "11",
            rows: [
              {
                changed_count: 1,
                created_at: "2026-09-06T12:00:00Z",
                domain: "prices",
                entity_ids: { product_ids: [id(2)] },
                event_type: "price_changed",
                id: "11",
                requires_full_recovery: kind === "full-recovery",
                source: "fixture",
              },
            ],
            shopId,
          },
        },
      });
    }
    let syncFinished = false;
    const sync = coordinator.syncNow(shopId).then(() => {
      syncFinished = true;
    });
    await imageStarted.promise;
    try {
      // Let the microtasks from the actual core apply and checkpoint complete. The
      // independent image promise remains deliberately unresolved across this turn.
      await new Promise((resolve) => setImmediate(resolve));
      const watermark = [...platform.storage.entries()].find(([key]) =>
        key.includes("syncWatermark"),
      );
      console.info(
        JSON.stringify({
          witness: "catalog-core-sync",
          kind,
          syncFinished,
          watermark: watermark ? JSON.parse(watermark[1]).afterId : null,
        }),
      );
      assert.equal(syncFinished, true, "checkpoint waited for optional image resolution");
      assert.equal(catalogCacheGeneration, generation + 1, "invalidate before reloading rows");
      assert.equal(sensitiveCaches.generation, generation + 1);
      assert.equal(p.data.products[0].price_text, "1.200");
      assert.ok(p.data.products.every((row) => row.thumbnail_url === null));
      if (kind === "full-recovery")
        assert.equal(watermark, undefined, "force next canonical reconciliation");
      else assert.equal(JSON.parse(watermark[1]).afterId, "11");
    } finally {
      releaseImage.resolve();
      await sync;
      await imageBatches[0];
    }
    assert.ok(p.data.products.every((row) => row.thumbnail_url?.includes("/ready/")));
  });
}

test("native pull-down refresh completes while optional thumbnail remains delayed", async () => {
  const { a, p, imageBatches } = fixture();
  a.salesClient.catalogPage = async () => imageRows(3);
  const imageStarted = deferredImageReply();
  const releaseImage = deferredImageReply();
  const stopped = { count: 0 };
  globalThis.wx.stopPullDownRefresh = () => stopped.count++;
  a.imageClient.readUrls = async (_shop, refs) => {
    imageStarted.resolve();
    await releaseImage.promise;
    return imageReply(refs);
  };
  p.onPullDownRefresh();
  await imageStarted.promise;
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped.count, 1);
    assert.equal(p.data.loading, false);
    assert.equal(p.data.products.length, 3);
    assert.ok(p.data.products.every((row) => row.thumbnail_url === null));
  } finally {
    releaseImage.resolve();
    await imageBatches[0];
  }
  assert.ok(p.data.products.every((row) => row.thumbnail_url));
});

for (const boundary of ["session", "shop", "unload"]) {
  test(`stale catalog read rejection cannot publish an error after ${boundary} boundary`, async () => {
    const { a, p } = fixture();
    const catalogStarted = deferredImageReply();
    const read = deferredImageReply();
    a.salesClient.catalogPage = () => {
      catalogStarted.resolve();
      return read.promise;
    };
    const pending = p.refresh(true);
    await catalogStarted.promise;
    if (boundary === "session") a.sessionStore.generation++;
    else if (boundary === "shop") a.activeShop = { ...a.activeShop, shop_id: id(9999) };
    else p.onUnload();
    read.reject(new Error("stale catalog read"));
    await pending;
    assert.equal(p.data.errorMessage, "");
  });
}
