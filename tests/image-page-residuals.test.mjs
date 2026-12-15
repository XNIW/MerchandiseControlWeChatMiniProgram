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
function fixture(name = "database") {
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
  return { a, p };
}
test("all 50 page thumbnails survive a smaller reusable URL cache", async () => {
  const { a, p } = fixture();
  a.salesClient.catalogPage = async () =>
    Array.from({ length: 50 }, (_, i) => ({
      product_id: id(i + 2),
      primary_image_version_id: id(i + 102),
      updated_at: "2026-09-25T12:00:00Z",
      retail_price: 1,
    }));
  await p.refresh(true);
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
