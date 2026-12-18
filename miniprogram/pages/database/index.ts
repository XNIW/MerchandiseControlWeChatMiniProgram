import type { MerchandiseControlApp } from "../../app";
import { formatCatalogNumber } from "../../lib/catalog-numbers";
import type { CatalogProduct } from "../../lib/contracts";
import { ProductImageCache } from "../../lib/product-image-cache";
import type { ProductImageReadResult } from "../../lib/product-image-mutation-client";
import type { MiniSyncNotification } from "../../lib/sync-coordinator";
import { translationsFor } from "../../locales/index";
import {
  boundCatalogSearch,
  hasCatalogCapability,
  readErrorTranslationKey,
} from "../catalog-management";

type ProductRow = CatalogProduct & {
  readonly price_text: string;
  readonly thumbnail_url: string | null;
};
const app = getApp<MerchandiseControlApp>();
const catalogPageSize = 50;
const catalogWindowSize = 3 * catalogPageSize;
const imageCache = new ProductImageCache(20, app.sessionStore);
app.sensitiveCaches.register(imageCache, ["catalog", "prices"]);

type CatalogCursor = Pick<CatalogProduct, "cursor_text" | "product_id" | "updated_at">;

interface CatalogWindow {
  readonly context: string;
  readonly anchor: CatalogCursor | null;
  readonly previous: readonly (CatalogCursor | null)[];
  readonly tail: CatalogCursor | null;
}

interface DatabaseRuntime {
  sequence?: number;
  mounted?: boolean;
  imageEpoch?: number;
  imageRetries?: Set<string>;
  scope?: string;
  unsubscribeSync: (() => boolean) | undefined;
  window?: CatalogWindow;
}

function pageRuntime(page: unknown): DatabaseRuntime {
  return page as DatabaseRuntime;
}

function productCursor(product: CatalogCursor | null | undefined): CatalogCursor | null {
  return product
    ? {
        cursor_text: product.cursor_text,
        product_id: product.product_id,
        updated_at: product.updated_at,
      }
    : null;
}

function cachedThumbnail(
  shopId: string,
  product: Pick<CatalogProduct, "primary_image_version_id" | "product_id">,
): string | null {
  if (!product.primary_image_version_id) return null;
  return (
    imageCache.get({
      productId: product.product_id,
      shopId,
      variant: "thumb",
      versionId: product.primary_image_version_id,
    })?.signedUrl ?? null
  );
}

Page({
  data: {
    canCreate: false,
    canLoadPrevious: false,
    categoryFilterId: "",
    currencyCode: "",
    errorMessage: "",
    featureReady: app.featureReady,
    hasMore: false,
    windowFull: false,
    loading: false,
    products: [] as readonly ProductRow[],
    search: "",
    sortIndex: 0,
    sortLabels: [] as readonly string[],
    sorts: ["updated_desc", "name_asc", "barcode_asc"],
    supplierFilterId: "",
    text: translationsFor(app.locale),
  },
  onPullDownRefresh() {
    if (!app.featureReady) {
      wx.stopPullDownRefresh();
      return;
    }
    void this.refresh(true).finally(() => wx.stopPullDownRefresh());
  },
  onShow() {
    pageRuntime(this).mounted = true;
    const text = translationsFor(app.locale);
    this.setData({
      canCreate: hasCatalogCapability(app.activeShop, "can_write_products"),
      currencyCode: app.activeShop?.currency_code ?? "",
      sortLabels: [text.recentlyUpdated, text.nameAscending, text.barcodeAscending],
      text,
    });
    wx.setNavigationBarTitle({ title: text.database });
    if (!app.featureReady) return;
    pageRuntime(this).unsubscribeSync?.();
    pageRuntime(this).unsubscribeSync = app.syncCoordinator?.subscribe((notification) =>
      this.applySync(notification),
    );
    void this.refresh(true);
  },
  onHide() {
    pageRuntime(this).unsubscribeSync?.();
    pageRuntime(this).unsubscribeSync = undefined;
  },
  onUnload() {
    pageRuntime(this).mounted = false;
    delete pageRuntime(this).window;
    pageRuntime(this).sequence = (pageRuntime(this).sequence ?? 0) + 1;
    pageRuntime(this).imageEpoch = (pageRuntime(this).imageEpoch ?? 0) + 1;
    pageRuntime(this).unsubscribeSync?.();
    pageRuntime(this).unsubscribeSync = undefined;
  },
  async applySync(notification: MiniSyncNotification) {
    if (!app.featureReady) return;
    const shop = app.activeShop;
    if (!shop || notification.shopId !== shop.shop_id || !app.salesClient) return;
    if (notification.kind === "reconcile") {
      await this.refresh(true, true);
      return;
    }
    // Reload only the already visible window through canonical keyset pages.
    // This covers every changed ID (including compact events), preserves server
    // ordering/filters and handles archived rows without per-entity fan-out.
    if (
      notification.events.some((event) => event.domain === "catalog" || event.domain === "prices")
    ) {
      await this.refresh(true, true);
    }
  },
  search(event: WechatMiniprogram.Input) {
    const search = boundCatalogSearch(event.detail.value);
    const holder = this as unknown as DatabaseRuntime & { timer?: number };
    holder.sequence = (holder.sequence ?? 0) + 1;
    this.setData({ canLoadPrevious: false, hasMore: false, loading: false, products: [], search });
    if (holder.timer !== undefined) clearTimeout(holder.timer);
    holder.timer = setTimeout(() => void this.refresh(true), 350);
  },
  chooseSort(event: WechatMiniprogram.PickerChange) {
    this.setData({ sortIndex: Number(event.detail.value), products: [] });
    void this.refresh(true);
  },
  async ensureShop(sequence: number, sessionGeneration: number) {
    if (!app.featureReady) return null;
    if (app.sessionStore.load() === null) {
      app.clearSessionContext();
      delete pageRuntime(this).window;
      this.setData({
        canLoadPrevious: false,
        errorMessage: this.data.text.sessionExpired,
        hasMore: false,
        loading: false,
        products: [],
      });
      return null;
    }
    if (app.activeShop || !app.salesClient) return app.activeShop;
    const contextIsCurrent = () =>
      pageRuntime(this).sequence === sequence &&
      app.sessionStore.generation === sessionGeneration &&
      app.sessionStore.load() !== null;
    try {
      const shops = await app.salesClient.authorizedShops();
      if (!contextIsCurrent()) return null;
      if (app.activeShop) return app.activeShop;
      const shop = shops[0] ?? null;
      if (shop) app.selectShop(shop);
      this.setData({
        canCreate: hasCatalogCapability(shop, "can_write_products"),
        currencyCode: shop?.currency_code ?? "",
        ...(shop ? {} : { loading: false }),
      });
      return shop;
    } catch (error) {
      if (contextIsCurrent()) {
        this.setData({
          errorMessage: this.data.text[readErrorTranslationKey(error)],
          loading: false,
        });
      }
      return null;
    }
  },
  async refresh(reset: boolean, preserveWindow = false, goBack = false) {
    const holder = pageRuntime(this);
    const sequence = (holder.sequence ?? 0) + 1;
    holder.sequence = sequence;
    const sessionGeneration = app.sessionStore.generation;
    const previousScope = holder.scope;
    holder.scope = JSON.stringify([sessionGeneration, app.activeShop?.shop_id]);
    if (previousScope !== undefined && previousScope !== holder.scope) {
      delete holder.window;
      app.pendingCatalogFilter = null;
      this.setData({
        canCreate: false,
        canLoadPrevious: false,
        categoryFilterId: "",
        currencyCode: "",
        hasMore: false,
        products: [],
        supplierFilterId: "",
      });
    }
    const shop = await this.ensureShop(sequence, sessionGeneration);
    if (
      !shop ||
      !app.salesClient ||
      holder.sequence !== sequence ||
      app.sessionStore.generation !== sessionGeneration
    ) {
      return;
    }
    holder.scope = JSON.stringify([sessionGeneration, shop.shop_id]);
    const cacheGeneration = app.sensitiveCaches.generation;
    const contextIsCurrent = () =>
      holder.mounted !== false &&
      holder.sequence === sequence &&
      app.sessionStore.generation === sessionGeneration &&
      app.sessionStore.load() !== null &&
      app.sensitiveCaches.generation === cacheGeneration &&
      app.activeShop?.shop_id === shop.shop_id;
    const pendingFilter = reset ? app.pendingCatalogFilter : null;
    if (pendingFilter) {
      app.pendingCatalogFilter = null;
      this.setData({
        categoryFilterId: pendingFilter.categoryId ?? "",
        supplierFilterId: pendingFilter.supplierId ?? "",
      });
    }
    const categoryFilterId = pendingFilter
      ? (pendingFilter.categoryId ?? "")
      : this.data.categoryFilterId;
    const supplierFilterId = pendingFilter
      ? (pendingFilter.supplierId ?? "")
      : this.data.supplierFilterId;
    const sort = this.data.sorts[this.data.sortIndex] as
      | "barcode_asc"
      | "name_asc"
      | "updated_desc";
    const search = this.data.search;
    const context = JSON.stringify([
      app.sessionStore.generation,
      shop.shop_id,
      search,
      sort,
      categoryFilterId,
      supplierFilterId,
    ]);
    const window = holder.window;
    const scopeChanged = window !== undefined && window.context !== context;
    const restart = scopeChanged || (reset && !preserveWindow);
    const previous = restart ? [] : (window?.previous ?? []);
    if (goBack && previous.length === 0 && !restart) return;
    const forward = !restart && !reset && !goBack && this.data.products.length >= catalogWindowSize;
    const backward = !restart && goBack;
    const replace = reset || restart || forward || backward;
    const tail = window?.tail ?? this.data.products[this.data.products.length - 1];
    const anchor = productCursor(
      restart ? null : forward ? tail : backward ? previous[previous.length - 1] : window?.anchor,
    );
    const windowSize = backward
      ? catalogWindowSize
      : preserveWindow && !restart
        ? Math.max(catalogPageSize, this.data.products.length)
        : catalogPageSize;
    const limit = replace
      ? windowSize
      : Math.min(windowSize, catalogWindowSize - this.data.products.length);
    let last: CatalogCursor | null | undefined = replace ? anchor : tail;
    if (replace) {
      holder.imageRetries = new Set();
      holder.imageEpoch = (holder.imageEpoch ?? 0) + 1;
    }
    this.setData({
      canCreate: hasCatalogCapability(shop, "can_write_products"),
      currencyCode: shop.currency_code ?? "",
      errorMessage: "",
      loading: true,
      ...(restart ? { canLoadPrevious: false, hasMore: false, products: [] } : {}),
    });
    try {
      const products: CatalogProduct[] = [];
      const knownIds = new Set(replace ? [] : this.data.products.map((item) => item.product_id));
      let hasMore = true;
      let rawCount = 0;
      while (rawCount < limit) {
        const pageLimit = replace ? catalogPageSize : Math.min(catalogPageSize, limit - rawCount);
        const batch = await app.salesClient.catalogPage(shop.shop_id, {
          ...(categoryFilterId ? { categoryId: categoryFilterId } : {}),
          ...(last ? { cursorId: last.product_id } : {}),
          ...(sort === "updated_desc" && last?.updated_at ? { cursorAt: last.updated_at } : {}),
          ...(sort !== "updated_desc" && typeof last?.cursor_text === "string"
            ? { cursorText: last.cursor_text }
            : {}),
          limit: pageLimit,
          ...(search ? { search } : {}),
          sort,
          ...(supplierFilterId ? { supplierId: supplierFilterId } : {}),
        });
        if (!contextIsCurrent()) return;
        if (batch.length > pageLimit) throw new Error("catalog_page_invalid");
        rawCount += batch.length;
        for (const product of batch) {
          if (knownIds.has(product.product_id)) continue;
          knownIds.add(product.product_id);
          products.push(product);
        }
        const next = batch[batch.length - 1];
        if (
          next &&
          next.product_id === last?.product_id &&
          (sort === "updated_desc"
            ? next.updated_at === last.updated_at
            : next.cursor_text === last.cursor_text)
        ) {
          throw new Error("catalog_cursor_invalid");
        }
        // A move in the selected sort can put an already rendered row in a later batch.
        // Advance using the server's last raw tuple even if the whole batch was deduplicated.
        if (next) last = next;
        if (batch.length < pageLimit) {
          hasMore = false;
          break;
        }
      }
      const rows: ProductRow[] = products.map((product) => ({
        ...product,
        price_text: formatCatalogNumber(product.retail_price),
        thumbnail_url: cachedThumbnail(shop.shop_id, product),
      }));
      if (!contextIsCurrent()) return;
      const existing = this.data.products;
      if (forward && rows.length === 0) {
        this.setData({ hasMore: false, loading: false });
        void this.hydrateThumbnails(shop.shop_id, sessionGeneration, contextIsCurrent);
        return;
      }
      if (replace) {
        // Replacing a shorter result must discard any stale tail. Initialize only the first
        // page before applying bounded patches for the remaining rows.
        if (existing.length === 0 || existing.length > rows.length) {
          this.setData({ products: rows.slice(0, catalogPageSize) });
          this.patchProductRows(rows.slice(catalogPageSize), catalogPageSize);
        } else {
          this.patchProductRows(rows, 0);
        }
      } else {
        this.patchProductRows(rows, existing.length);
      }
      const anchors = forward
        ? [...previous, window?.anchor ?? null]
        : backward
          ? previous.slice(0, -1)
          : previous;
      holder.window = {
        anchor,
        context,
        previous: anchors,
        tail: productCursor(last),
      };
      this.setData({
        canLoadPrevious: anchors.length > 0,
        hasMore,
        windowFull: this.data.products.length >= catalogWindowSize,
        loading: false,
      });
      if (forward || backward) wx.pageScrollTo({ duration: 0, selector: "#catalog-results" });

      // Images are optional presentation data. Publish the entire catalog window first so a slow
      // image service cannot block the rows, prices or pagination. A subsequent refresh cancels
      // this sequence and includes still-missing images from its own visible window.
      void this.hydrateThumbnails(shop.shop_id, sessionGeneration, contextIsCurrent);
    } catch (error) {
      if (!contextIsCurrent()) return;
      this.setData({ errorMessage: this.data.text[readErrorTranslationKey(error)] });
      if (preserveWindow) throw new Error("catalog_refresh_failed");
    } finally {
      if (holder.mounted !== false && holder.sequence === sequence) {
        this.setData({ loading: false });
      }
    }
  },
  async hydrateThumbnails(
    shopId: string,
    sessionGeneration: number,
    contextIsCurrent: () => boolean,
  ) {
    const holder = pageRuntime(this);
    if (!contextIsCurrent()) return;
    try {
      const missing = this.data.products.filter(
        (item) =>
          item.primary_image_version_id &&
          !item.thumbnail_url &&
          !holder.imageRetries?.has(
            `${sessionGeneration}:${shopId}:${item.product_id}:${item.primary_image_version_id}`,
          ),
      );
      for (let offset = 0; app.imageClient && offset < missing.length; offset += 16) {
        if (!contextIsCurrent()) return;
        const batch = missing.slice(offset, offset + 16);
        const imageResult: ProductImageReadResult = await app.imageClient.readUrls(
          shopId,
          batch.flatMap((item) =>
            item.primary_image_version_id
              ? [
                  {
                    productId: item.product_id,
                    variant: "thumb" as const,
                    versionId: item.primary_image_version_id,
                  },
                ]
              : [],
          ),
        );
        if (!contextIsCurrent()) return;
        const requestedVersions = new Map(
          batch.map((item) => [item.product_id, item.primary_image_version_id]),
        );
        const visibleIndexes = new Map(
          this.data.products.map((item, index) => [item.product_id, index]),
        );
        const updates: Record<string, string> = {};
        for (const image of imageResult.items) {
          if (
            image.status !== "ready" ||
            image.variant !== "thumb" ||
            requestedVersions.get(image.productId) !== image.versionId
          )
            continue;
          const index = visibleIndexes.get(image.productId);
          const row = index === undefined ? undefined : this.data.products[index];
          if (
            index === undefined ||
            !row ||
            row.primary_image_version_id !== image.versionId ||
            row.thumbnail_url
          )
            continue;
          imageCache.set(shopId, image);
          updates[`products[${index}].thumbnail_url`] = image.signedUrl;
        }
        if (Object.keys(updates).length) this.setData(updates);
      }
    } catch {
      if (contextIsCurrent()) {
        this.setData({ errorMessage: this.data.text.imageManagementUnavailable });
      }
    }
  },
  patchProductRows(rows: readonly ProductRow[], firstIndex: number) {
    // setData sends values across the logic/render boundary. Updating data paths keeps each
    // transfer to one keyset page while preserving already rendered rows and scroll position.
    for (let offset = 0; offset < rows.length; offset += catalogPageSize) {
      const updates: Record<string, ProductRow> = {};
      for (const [index, row] of rows.slice(offset, offset + catalogPageSize).entries()) {
        updates[`products[${firstIndex + offset + index}]`] = row;
      }
      this.setData(updates);
    }
  },
  async imageFailed(event: WechatMiniprogram.BaseEvent) {
    const { id, version, url } = event.currentTarget.dataset;
    const index = this.data.products.findIndex(
      (item) =>
        item.product_id === id &&
        item.primary_image_version_id === version &&
        item.thumbnail_url === url,
    );
    const row = this.data.products[index];
    const shop = app.activeShop;
    if (!row || !shop || !app.imageClient || app.sessionStore.load() === null) return;
    const holder = pageRuntime(this),
      imageEpoch = holder.imageEpoch,
      generation = app.sessionStore.generation,
      cacheGeneration = app.sensitiveCaches.generation;
    holder.imageRetries ??= new Set();
    const retries = holder.imageRetries;
    const key = `${generation}:${shop.shop_id}:${id}:${version}`;
    this.setData({ [`products[${index}].thumbnail_url`]: null });
    if (retries.has(key)) return;
    retries.add(key);
    try {
      const result = await app.imageClient.readUrls(shop.shop_id, [
        { productId: row.product_id, versionId: version, variant: "thumb" },
      ]);
      if (
        holder.mounted === false ||
        holder.imageEpoch !== imageEpoch ||
        app.sessionStore.generation !== generation ||
        app.sessionStore.load() === null ||
        app.sensitiveCaches.generation !== cacheGeneration ||
        app.activeShop?.shop_id !== shop.shop_id
      )
        return;
      const image = result.items.find(
        (item) => item.productId === id && item.versionId === version && item.variant === "thumb",
      );
      if (image?.status !== "ready") return;
      imageCache.set(shop.shop_id, image);
      const currentIndex = this.data.products.findIndex(
        (item) => item.product_id === id && item.primary_image_version_id === version,
      );
      if (currentIndex >= 0) {
        this.setData({ [`products[${currentIndex}].thumbnail_url`]: image.signedUrl });
      }
    } catch {
      // Keep the placeholder after one bounded renewal; refresh/onShow allows retry.
    }
  },
  loadMore() {
    if (this.data.hasMore && !this.data.loading) void this.refresh(false);
  },
  loadPrevious() {
    if (this.data.canLoadPrevious && !this.data.loading) void this.refresh(false, false, true);
  },
  openProduct(event: WechatMiniprogram.BaseEvent) {
    wx.navigateTo({
      url: `/pages/product-detail/index?id=${encodeURIComponent(String(event.currentTarget.dataset.id))}`,
    });
  },
  createProduct() {
    if (!hasCatalogCapability(app.activeShop, "can_write_products")) return;
    wx.navigateTo({ url: "/pages/product-form/index?mode=create" });
  },
  openCategories() {
    wx.navigateTo({ url: "/pages/categories/index" });
  },
  openSuppliers() {
    wx.navigateTo({ url: "/pages/suppliers/index" });
  },
  openHistory() {
    wx.switchTab({ url: "/pages/history/index" });
  },
  viewArchived() {
    wx.navigateTo({ url: "/pages/catalog-lifecycle/index?type=product" });
  },
  clearCatalogFilter() {
    this.setData({ categoryFilterId: "", supplierFilterId: "" });
    void this.refresh(true);
  },
});
