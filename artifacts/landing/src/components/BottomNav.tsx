import { Link, useLocation } from "wouter";
import {
  CircleUserRound, ClipboardList, Gamepad2, Home, Search, Sparkles,
} from "lucide-react";
import { cn } from "@/lib/format";
import { haptic } from "@/lib/telegram";

/**
 * Phase 4 shop navigation: Home / Game / Digital / Search / Orders / Account.
 * Older destinations (Shop, Wallet, Play, VPN, Top Up, Profile…) keep their
 * routes and stay reachable from Account / Home; they just no longer own a
 * bottom-nav slot.
 */
const tabs = [
  { href: "/", label: "Home", icon: Home, match: (loc: string) => loc === "/" },
  { href: "/game", label: "Game", icon: Gamepad2, match: (loc: string) => loc.startsWith("/game") },
  { href: "/digital", label: "Digital", icon: Sparkles, match: (loc: string) => loc.startsWith("/digital") },
  {
    href: "/search", label: "Search", icon: Search,
    match: (loc: string) => loc.startsWith("/search") || loc.startsWith("/shop"),
  },
  { href: "/orders", label: "Orders", icon: ClipboardList, match: (loc: string) => loc.startsWith("/orders") },
  {
    href: "/profile", label: "Account", icon: CircleUserRound,
    match: (loc: string) =>
      ["/profile", "/account", "/wallet", "/topup", "/settings", "/addresses",
       "/notifications", "/play", "/spin", "/checkin", "/referral", "/redeem",
       "/vpn", "/reviews", "/faq", "/support"].some((p) => loc.startsWith(p)),
  },
] as const;

export function BottomNav() {
  const [loc] = useLocation();
  return (
    <nav
      className="fixed bottom-0 inset-x-0 z-50 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-2 md:hidden"
      data-testid="bottom-nav"
      aria-label="Shop"
    >
      <div className="glass-strong rounded-3xl mx-auto max-w-md px-1.5 py-1.5 flex items-stretch justify-between">
        {tabs.map((t) => {
          const active = t.match(loc);
          const Icon = t.icon;
          return (
            <Link
              key={t.href}
              href={t.href}
              onClick={() => haptic("selection")}
              className="flex-1"
              data-testid={`nav-${t.label.toLowerCase()}`}
              aria-current={active ? "page" : undefined}
            >
              <div
                className={cn(
                  "pressable flex min-h-11 flex-col items-center justify-center gap-0.5 rounded-2xl px-1 py-1.5",
                  active ? "bg-primary/15 text-primary" : "text-muted-foreground"
                )}
              >
                <Icon className="h-5 w-5" strokeWidth={active ? 2.4 : 2} />
                <span className="text-[10px] font-medium leading-none">{t.label}</span>
              </div>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
