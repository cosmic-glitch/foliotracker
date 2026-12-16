import { useState, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { User, ChevronDown, Pencil, Settings, LogOut, Link2, CalendarRange, Mountain, Scale, History, SlidersHorizontal } from 'lucide-react';
import { CustomizeSheet } from './CustomizeSheet';
import { useTimeframe } from '../context/TimeframeContext';

interface UserMenuProps {
  loggedInAs: string;
  onEdit?: () => void;
  onPermissions?: () => void;
  onShare?: () => void;
  onLogout: () => void;
  showEditAndPermissions?: boolean;
  // Portfolio the History item opens; defaults to the logged-in one.
  portfolioId?: string;
}

export function UserMenu({ loggedInAs, onEdit, onPermissions, onShare, onLogout, showEditAndPermissions = true, portfolioId }: UserMenuProps) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const { timeframe, setTimeframe } = useTimeframe();
  // The two view rows are mutually exclusive; unchecking either returns to 1D.
  const toggleView = (view: '30d' | '52w') => setTimeframe(timeframe === view ? 'day' : view);

  useEffect(() => {
    if (!open) return;

    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }

    function handleEscape(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  return (
    <div className="relative" ref={menuRef}>
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 px-2.5 py-1 bg-accent/10 rounded-lg hover:bg-accent/15 transition-colors cursor-pointer"
      >
        <User className="w-3.5 h-3.5 text-accent" />
        <span className="text-sm font-medium text-accent">
          {loggedInAs.toUpperCase()}
        </span>
        <ChevronDown className={`w-3 h-3 text-accent transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-1.5 bg-card border border-border rounded-xl shadow-lg min-w-[200px] whitespace-nowrap py-1.5 z-50 animate-[fadeIn_0.15s_ease-out]">
          {showEditAndPermissions && onEdit && (
            <button
              onClick={() => { setOpen(false); onEdit(); }}
              className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
            >
              <Pencil className="w-4 h-4 text-text-secondary" />
              Edit Portfolio
            </button>
          )}
          {showEditAndPermissions && onPermissions && (
            <button
              onClick={() => { setOpen(false); onPermissions(); }}
              className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
            >
              <Settings className="w-4 h-4 text-text-secondary" />
              Permissions
            </button>
          )}
          {showEditAndPermissions && onShare && (
            <button
              onClick={() => { setOpen(false); onShare(); }}
              className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
            >
              <Link2 className="w-4 h-4 text-text-secondary" />
              Share
            </button>
          )}
          {showEditAndPermissions && (onEdit || onPermissions || onShare) && (
            <div className="mx-3 my-1 border-t border-border" />
          )}
          {/* Compare lives here rather than as a standalone header button so
              the header stays uncluttered; /compare is reachable to any
              logged-in user regardless of which page they're on. */}
          <button
            onClick={() => { setOpen(false); navigate('/compare'); }}
            className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
          >
            <Scale className="w-4 h-4 text-text-secondary" />
            Compare
          </button>
          <button
            onClick={() => { setOpen(false); navigate(`/${portfolioId ?? loggedInAs}/history`); }}
            className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
          >
            <History className="w-4 h-4 text-text-secondary" />
            Portfolio History
          </button>
          <div className="mx-3 my-1 border-t border-border" />
          {/* Global view — drives the landing list, the portfolio page's
              TotalValue headline, the chart and the holdings Chg columns
              together. 1D is the default when neither row is checked. */}
          <button
            onClick={() => toggleView('30d')}
            className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
          >
            <CalendarRange className="w-4 h-4 text-text-secondary" />
            30-Day View
            <span className={`ml-auto w-4 h-4 rounded border flex items-center justify-center text-xs ${
              timeframe === '30d'
                ? 'bg-accent border-accent text-white'
                : 'border-border'
            }`}>
              {timeframe === '30d' && '✓'}
            </span>
          </button>
          <button
            onClick={() => toggleView('52w')}
            className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
          >
            <Mountain className="w-4 h-4 text-text-secondary" />
            From 52W High
            <span className={`ml-auto w-4 h-4 rounded border flex items-center justify-center text-xs ${
              timeframe === '52w'
                ? 'bg-accent border-accent text-white'
                : 'border-border'
            }`}>
              {timeframe === '52w' && '✓'}
            </span>
          </button>
          {/* Set-and-forget preferences (benchmarks, theme). The check rows
              above stay one tap since they get flipped often. */}
          <button
            onClick={() => { setOpen(false); setCustomizeOpen(true); }}
            className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-card-hover transition-colors"
          >
            <SlidersHorizontal className="w-4 h-4 text-text-secondary" />
            Customize…
          </button>
          <div className="mx-3 my-1 border-t border-border" />
          <button
            onClick={() => { setOpen(false); onLogout(); }}
            className="w-full px-4 py-2.5 flex items-center gap-3 text-sm text-text-primary hover:bg-negative/10 hover:text-negative transition-colors"
          >
            <LogOut className="w-4 h-4 text-text-secondary" />
            Log Out
          </button>
        </div>
      )}
      {customizeOpen && <CustomizeSheet onClose={() => setCustomizeOpen(false)} />}
    </div>
  );
}
