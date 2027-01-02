// Admin Product Management (Phase 3). Tabbed sections over the MANAGER+
// /admin/product-management + /admin/supply APIs. Route stays /admin/products.
import { useState } from "react";
import {
  Activity as ActivityIcon, ArrowLeftRight, FolderTree, LayoutDashboard,
  Library as LibraryIcon, Link2, Truck,
} from "lucide-react";
import { Layout } from "@/components/Layout";
import type { AdminProduct } from "@/lib/adminProducts";
import Dashboard from "./admin-products/Dashboard";
import Library from "./admin-products/Library";
import ProductForm from "./admin-products/ProductForm";
import ProductDetail from "./admin-products/ProductDetail";
import Categories from "./admin-products/Categories";
import Suppliers from "./admin-products/Suppliers";
import Mappings from "./admin-products/Mappings";
import ImportExport from "./admin-products/ImportExport";
import Activity from "./admin-products/Activity";

const TABS = [
  ["dashboard", "Dashboard", LayoutDashboard],
  ["library", "Library", LibraryIcon],
  ["categories", "Categories", FolderTree],
  ["suppliers", "Suppliers", Truck],
  ["mappings", "Mappings", Link2],
  ["import-export", "Import / Export", ArrowLeftRight],
  ["activity", "Activity", ActivityIcon],
] as const;
type Tab = (typeof TABS)[number][0];

type View =
  | { kind: "tab"; tab: Tab }
  | { kind: "create" }
  | { kind: "edit"; product: AdminProduct }
  | { kind: "detail"; productId: string };

export default function AdminProducts() {
  const [view, setView] = useState<View>({ kind: "tab", tab: "dashboard" });
  const tab: Tab = view.kind === "tab" ? view.tab : "library";

  return (
    <Layout title="Product Management" showBack showNav>
      <div className="mx-auto max-w-6xl space-y-4 pb-10">
        <div className="flex gap-2 overflow-x-auto pb-1">
          {TABS.map(([id, label, Icon]) => (
            <button key={id} onClick={() => setView({ kind: "tab", tab: id })}
              className={`pressable inline-flex shrink-0 items-center gap-1.5 rounded-full border px-4 py-2 text-sm ${
                tab === id && view.kind === "tab"
                  ? "border-primary/50 bg-primary/15 text-primary"
                  : "border-white/10 text-white/70"}`}>
              <Icon className="h-4 w-4" /> {label}
            </button>
          ))}
        </div>

        {view.kind === "create" && (
          <ProductForm product={null}
            onCancel={() => setView({ kind: "tab", tab: "library" })}
            onDone={(id) => setView(id
              ? { kind: "detail", productId: id }
              : { kind: "tab", tab: "library" })} />
        )}
        {view.kind === "edit" && (
          <ProductForm product={view.product}
            onCancel={() => setView({ kind: "detail", productId: view.product.id })}
            onDone={() => setView({ kind: "detail", productId: view.product.id })} />
        )}
        {view.kind === "detail" && (
          <ProductDetail productId={view.productId}
            onBack={() => setView({ kind: "tab", tab: "library" })}
            onEdit={(product) => setView({ kind: "edit", product })} />
        )}
        {view.kind === "tab" && view.tab === "dashboard" && (
          <Dashboard onJump={(t) => setView({ kind: "tab", tab: t as Tab })} />
        )}
        {view.kind === "tab" && view.tab === "library" && (
          <Library
            onCreate={() => setView({ kind: "create" })}
            onEdit={(product) => setView({ kind: "edit", product })}
            onOpen={(product) => setView({ kind: "detail", productId: product.id })} />
        )}
        {view.kind === "tab" && view.tab === "categories" && <Categories />}
        {view.kind === "tab" && view.tab === "suppliers" && <Suppliers />}
        {view.kind === "tab" && view.tab === "mappings" && <Mappings />}
        {view.kind === "tab" && view.tab === "import-export" && <ImportExport />}
        {view.kind === "tab" && view.tab === "activity" && <Activity />}
      </div>
    </Layout>
  );
}
