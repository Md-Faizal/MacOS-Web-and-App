import React from 'react';
import { CreditCard, FileText, Monitor, Moon, ShoppingBag, Sun } from 'lucide-react';
import { ThemeMode, useTheme } from '../theme/ThemeProvider';
import { AnimatedSegmentedSlider, SegmentedOption } from './AnimatedSegmentedSlider';

export type PortalTab = 'overview' | 'order' | 'pay';

interface FloatingDockProps {
  activeTab: PortalTab;
  onSelectTab: (tab: PortalTab) => void;
  hasCustomerSession: boolean;
  cartCount: number;
  outstandingAmount: number;
}

export const FloatingDock: React.FC<FloatingDockProps> = ({
  activeTab,
  onSelectTab,
  hasCustomerSession,
  cartCount,
  outstandingAmount,
}) => {
  const { mode, setMode } = useTheme();

  const cycleTheme = () => {
    const order: ThemeMode[] = ['system', 'light', 'dark'];
    const next = order[(order.indexOf(mode) + 1) % order.length];
    setMode(next);
  };

  const ThemeIcon = mode === 'light' ? Sun : mode === 'dark' ? Moon : Monitor;

  const navItems: SegmentedOption<PortalTab>[] = [
    {
      id: 'overview',
      label: 'Overview',
      icon: FileText,
      disabled: !hasCustomerSession,
    },
    {
      id: 'order',
      label: 'Order',
      icon: ShoppingBag,
      badge: cartCount > 0 ? cartCount : undefined,
      disabled: !hasCustomerSession,
    },
    {
      id: 'pay',
      label: 'Pay',
      icon: CreditCard,
      badge: outstandingAmount > 0 ? 'Due' : undefined,
    },
  ];

  return (
    <div className="no-print fixed bottom-5 left-1/2 z-50 -translate-x-1/2 px-3">
      <nav
        aria-label="Portal Navigation Dock"
        className="floating-dock flex items-center gap-1 rounded-full p-1"
      >
        <AnimatedSegmentedSlider
          options={navItems}
          value={activeTab}
          onChange={onSelectTab}
          variant="dock"
        />

        <div className="mx-1 h-5 w-px bg-slate-200 dark:bg-white/10" />

        <button
          type="button"
          onClick={cycleTheme}
          title={`Theme: ${mode} (click to switch)`}
          aria-label={`Current theme: ${mode}`}
          className="flex items-center gap-1.5 rounded-full px-3 py-2 text-xs font-medium text-slate-600 transition hover:bg-slate-900/5 hover:text-slate-950 dark:text-slate-300 dark:hover:bg-white/10 dark:hover:text-white"
        >
          <ThemeIcon className="h-4 w-4" />
          <span className="hidden capitalize sm:inline">{mode}</span>
        </button>
      </nav>
    </div>
  );
};
