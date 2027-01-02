import { type ReactNode, useEffect } from "react";
import { Link, useLocation } from "wouter";
import {
  ChevronLeft, CircleUserRound, ClipboardList, Gamepad2, Home, Search, Sparkles,
} from "lucide-react";
import { BottomNav } from "./BottomNav";
import { getTg, haptic } from "@/lib/telegram";

interface Props {
  title?: string;
  showBack?: boolean;
  showNav?: boolean;
  right?: ReactNode;
  children: ReactNode;
}

export function Layout({ title, showBack, showNav = true, right, children }: Props) {
  const [, navigate] = useLocation();

  useEffect(() => {
    const tg = getTg();
    if (!tg) return undefined;
    if (!showBack) {
      tg.BackButton.hide();
      return undefined;
    }
    const handler = () => {
      haptic("light");
      if (history.length > 1) history.back();
      else navigate("/");
    };
    tg.BackButton.show();
    tg.BackButton.onClick(handler);
    return () => {
      tg.BackButton.offClick(handler);
      tg.BackButton.hide();
    };
  }, [showBack, navigate]);

  return (
    <div className="min-h-dvh pb-24 md:pb-10">
      <header className="sticky top-0 z-40 border-b border-primary/15 bg-[#0C0A08]/85 px-4 pt-[env(safe-area-inset-top)] backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-3">
          {showBack && (
            <button
              aria-label="Back"
              onClick={() => {
                haptic("light");
                if (history.length > 1) history.back();
                else navigate("/");
              }}
              className="pressable glass flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
              data-testid="header-back"
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
          )}
          <Link
            href="/"
            onClick={() => haptic("selection")}
            className="flex shrink-0 items-center gap-2 text-lg font-black tracking-tight"
            aria-label="Mental Gaming Store — home"
          >
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-primary text-primary-foreground">
              <Gamepad2 className="h-5 w-5" />
            </span>
            <span>
              Mental <span className="text-primary">Gaming</span>
            </span>
          </Link>
          <nav className="hidden flex-1 items-center justify-center gap-1 md:flex" aria-label="Shop">
            <NavLink href="/" icon={<Home className="h-4 w-4" />} label="Home" />
            <NavLink href="/game" icon={<Gamepad2 className="h-4 w-4" />} label="Game" />
            <NavLink href="/digital" icon={<Sparkles className="h-4 w-4" />} label="Digital" />
            <NavLink href="/search" icon={<Search className="h-4 w-4" />} label="Search" />
            <NavLink href="/orders" icon={<ClipboardList className="h-4 w-4" />} label="Orders" />
          </nav>
          {title && title !== "Mental Gaming" && (
            <h1 className="hidden min-w-0 flex-1 truncate text-base font-semibold tracking-tight lg:block">
              {title}
            </h1>
          )}
          {right}
          <Link
            href="/profile"
            onClick={() => haptic("selection")}
            className="ml-auto hidden min-h-11 items-center gap-2 rounded-xl border border-white/10 bg-white/[.04] px-3 py-2 text-sm font-semibold hover:border-primary/50 sm:flex"
          >
            <CircleUserRound className="h-4 w-4 text-primary" /> Account
          </Link>
        </div>
      </header>
      <main className="px-4">{children}</main>
      {showNav && <BottomNav />}
    </div>
  );
}

function NavLink({ href, icon, label }: { href: string; icon: ReactNode; label: string }) {
  return (
    <Link
      href={href}
      onClick={() => haptic("selection")}
      className="flex min-h-11 items-center gap-2 rounded-xl px-3 py-2 text-sm text-muted-foreground hover:bg-white/[.06] hover:text-white"
    >
      {icon}
      {label}
    </Link>
  );
}
