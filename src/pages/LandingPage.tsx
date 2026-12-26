import { useState, useMemo, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { TrendingUp, Plus, Users, Lock, LogIn, ChevronRight, UserPlus, Briefcase, Shield } from 'lucide-react';
import { SignInModal } from '../components/SignInModal';
import { PermissionsModal } from '../components/PermissionsModal';
import { ShareModal } from '../components/ShareModal';
import { MarketStatusBadge } from '../components/MarketStatusBadge';
import { MoversStrip } from '../components/MoversStrip';
import { SessionSwitch } from '../components/SessionSwitch';
import { TextToggle } from '../components/TextToggle';
import { UpcomingEvents } from '../components/UpcomingEvents';
import { MarketPulse } from '../components/MarketPulse';
import { TickerDetailModal, type TickerDetailSubject } from '../components/TickerDetailModal';
import { UserMenu } from '../components/UserMenu';
import {
  usePortfolioList,
  isFullyBlurred,
  isDemoPortfolio,
  type Portfolio,
  type PortfolioDriver,
  type LandingBenchmark,
  type TickerCatalogEntry,
} from '../hooks/usePortfolioList';
import { useLoggedInPortfolio } from '../hooks/useLoggedInPortfolio';
import { useMarketPulse } from '../hooks/useMarketPulse';
import { useLandingViewAnalytics, logFeatureEvent } from '../hooks/useAnalytics';
import { useCountUp } from '../hooks/usePeakReveal';
import { useTickerDetailParam } from '../hooks/useTickerDetailParam';
import { useExtendedHours } from '../context/ExtendedHoursContext';
import { useTimeframe } from '../context/TimeframeContext';
import { Footer } from '../components/Footer';
import { loginToPortfolio } from '../lib/auth';
import { canonicalTicker } from '../utils/equivalentTickers';
import { formatCurrency } from '../utils/formatters';

// Compact signed dollar change for a leaderboard row — thousands with no
// decimals (-$612k), millions with two (-$1.23M), matched to the M-suffixed
// portfolio total beside it. (formatCurrency's compact mode renders k with one
// decimal — $612.0k — so the tighter $612k the row wants is formatted here.)
function formatCompactChange(value: number): string {
  const sign = value >= 0 ? '+' : '-';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${Math.round(abs / 1_000)}k`;
  return `${sign}$${Math.round(abs)}`;
}

// What the Users leaderboard measures: inline 1D / 1W / 30D / ATH switcher
// on the Users tab row (1D and 30D stay in sync with TimeframeContext; 1W and
// ATH are landing-local).
type RowView = '1d' | '1w' | '30d' | 'ath';

function getDisplayChangePercent(
  p: Portfolio,
  showExtendedHours: boolean,
  timeframe: RowView,
): number | null {
  if (timeframe === '1w') {
    const pct = showExtendedHours
      ? p.oneWeekChangePercent
      : p.regularOneWeekChangePercent ?? p.oneWeekChangePercent;
    return pct ?? null;
  }
  if (timeframe === '30d') {
    return showExtendedHours
      ? p.thirtyDayChangePercent
      : p.regularThirtyDayChangePercent ?? p.thirtyDayChangePercent;
  }
  if (timeframe === 'ath') {
    const pct = showExtendedHours
      ? p.athChangePercent
      : p.regularAthChangePercent ?? p.athChangePercent;
    return pct ?? null;
  }
  // 1D: a funds-only portfolio whose NAV hasn't repriced today has an unknown
  // day move (the stale-NAV reset zeroed it). Return null — not a flat 0% —
  // so the row renders "—" and is skipped from the "Top today" leader, rather
  // than falsely winning on a red day.
  const unknown = showExtendedHours
    ? p.dayChangeUnknown
    : (p.regularDayChangeUnknown ?? p.dayChangeUnknown);
  if (unknown) return null;
  return showExtendedHours
    ? (p.dayChangePercent ?? 0)
    : (p.regularDayChangePercent ?? p.dayChangePercent ?? 0);
}

function getBenchmarkChangePercent(
  b: LandingBenchmark,
  showExtendedHours: boolean,
  timeframe: RowView,
): number | null {
  if (timeframe === '1w') {
    return (showExtendedHours ? b.oneWeekChangePercent : b.regularOneWeekChangePercent ?? b.oneWeekChangePercent) ?? null;
  }
  if (timeframe === '30d') {
    return (showExtendedHours ? b.thirtyDayChangePercent : b.regularThirtyDayChangePercent ?? b.thirtyDayChangePercent) ?? null;
  }
  if (timeframe === 'ath') {
    return (showExtendedHours ? b.athChangePercent : b.regularAthChangePercent ?? b.athChangePercent) ?? null;
  }
  return (showExtendedHours ? b.dayChangePercent : b.regularDayChangePercent ?? b.dayChangePercent) ?? null;
}

function getOwnerDrivers(
  p: Portfolio,
  showExtendedHours: boolean,
  timeframe: RowView,
): PortfolioDriver[] {
  const td = p.topDrivers;
  if (!td) return [];
  if (timeframe === '1d') return showExtendedHours ? td.day : td.regularDay;
  if (timeframe === '1w') return showExtendedHours ? td.oneWeek : td.regularOneWeek;
  if (timeframe === '30d') return showExtendedHours ? td.thirtyDay : td.regularThirtyDay;
  return [];
}

function catalogEntryToDetailSubject(entry: TickerCatalogEntry): TickerDetailSubject {
  return {
    ticker: entry.ticker,
    name: entry.name,
    instrumentType: entry.instrumentType,
    currentPrice: entry.price,
    previousClose: entry.previousClose,
    regularMarketPrice: entry.regularPrice,
    extendedPrice: entry.extendedPrice,
    ...entry.fundamentals,
  };
}

// The dollar total a row displays, honoring the extended-hours basis. Shown as
// secondary context in each row (the board ranks by today's move, not size).
function getDisplayValue(p: Portfolio, showExtendedHours: boolean): number {
  return showExtendedHours
    ? (p.totalValue ?? 0)
    : (p.regularTotalValue ?? p.totalValue ?? 0);
}

// The dollar move a row displays — the $ counterpart to getDisplayChangePercent.
function getDisplayDayChange(
  p: Portfolio,
  showExtendedHours: boolean,
  timeframe: RowView,
): number | null {
  if (timeframe === '1w') {
    const change = showExtendedHours
      ? p.oneWeekChange
      : p.regularOneWeekChange ?? p.oneWeekChange;
    return change ?? null;
  }
  if (timeframe === '30d') {
    return showExtendedHours
      ? p.thirtyDayChange
      : p.regularThirtyDayChange ?? p.thirtyDayChange;
  }
  if (timeframe === 'ath') {
    const change = showExtendedHours
      ? p.athChange
      : p.regularAthChange ?? p.athChange;
    return change ?? null;
  }
  const unknown = showExtendedHours
    ? p.dayChangeUnknown
    : (p.regularDayChangeUnknown ?? p.dayChangeUnknown);
  if (unknown) return null;
  return showExtendedHours
    ? p.dayChange
    : p.regularDayChange ?? p.dayChange;
}

// The metric the leaderboard ranks by: the row's displayed day-change % (1D) or
// 30-day % (30D), per the active timeframe + extended-hours basis. Returns null
// for rows excluded from the ranking — the demo portfolio (a sample, not a
// competitor), fully-blurred portfolios (no access; the % is a placeholder), and
// rows whose move isn't known yet (stale-NAV funds in 1D, brand-new portfolios
// in 30D). Null-metric rows sink to the bottom, unranked (the demo last of all).
function getRankMetric(
  p: Portfolio,
  showExtendedHours: boolean,
  timeframe: RowView,
): number | null {
  if (isDemoPortfolio(p)) return null;
  if (isFullyBlurred(p)) return null;
  return getDisplayChangePercent(p, showExtendedHours, timeframe);
}

interface PortfolioListRowProps {
  portfolio: Portfolio;
  // Portfolio total — the row's prominent dollar figure (larger, bold, primary
  // color). It is NOT the ranking key: the board still ranks by % move (see the
  // caption + getRankMetric); the dollar is just shown with full visual weight
  // because it's a headline number visitors care about. Rendered full and
  // un-abbreviated (`$21,956,179`) as the dominant top tier of the row's right
  // cluster. Counts up to its fresh figure on price refetch (standalone
  // useCountUp in the row) so the landing numbers feel live; the tap-to-reveal
  // 52w-peak state machine, however, lives only on the portfolio detail page
  // (TotalValue), so the whole row stays a single tap target to the detail page.
  displayValue: number;
  // Today's dollar move, rendered on the smaller secondary tier beneath the
  // value as `-$25k (-0.55%)`. null when the active timeframe has no figure or
  // the viewer is allocation-only restricted ($ anonymized) — the secondary
  // line then shows just the % (or "—").
  displayChange: number | null;
  // Today's move % — the ranked metric, rendered in parentheses beside the
  // dollar move on the secondary tier (color carries the up/down signal).
  // null when the active timeframe has no figure (renders "—").
  displayChangePercent: number | null;
  shouldBlurValues: boolean;
  // When true, the row is restricted but allocation_public is ON: hide the $
  // total (a lock) but still show the day-change %.
  restrictedAllocOnly: boolean;
  // Leaderboard rank by today's move (1..N). null for rows with no real % —
  // they sink to the bottom and render "—".
  rank: number | null;
  // How many rows are ranked (have a real %). The top-3 podium icons only show
  // when ≥2 rows qualify — a leaderboard of one isn't a leaderboard. No row wash
  // for the leaders — the podium icon + top position already say "placed"; a
  // third cue for the same fact is redundant.
  rankedCount: number;
  // Signed-in owner's top P&L drivers for the active horizon (empty for every
  // other row). Tapping a chip opens TickerDetailModal without leaving /.
  drivers?: PortfolioDriver[];
  onOpenTicker?: (ticker: string) => void;
}

function BenchmarkListRow({
  benchmark,
  pct,
}: {
  benchmark: LandingBenchmark;
  pct: number;
}) {
  const pctColor = pct >= 0 ? 'text-positive' : 'text-negative';
  return (
    // Mirrors PortfolioListRow's 4-column `justify-between` geometry (w-22 /
    // w-28 / w-16 / w-4) so the % figure aligns on the exact same vertical rail
    // at every viewport width. The label overflows rightward into the empty
    // dollar slot, just as long handles do on PortfolioListRow.
    <div
      className="flex items-center justify-between pl-3 pr-4 py-1.5 bg-accent/[0.06]"
      aria-label={`${benchmark.label} benchmark ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`}
    >
      <span className="flex w-22 shrink-0 items-center gap-1.5">
        <span className="text-xs font-semibold uppercase tracking-wide text-text-secondary whitespace-nowrap">
          {benchmark.label}
        </span>
        <span className="px-1.5 py-[1px] rounded text-[10px] font-medium border border-border text-text-secondary whitespace-nowrap">
          benchmark
        </span>
      </span>
      <div className="w-28 shrink-0" aria-hidden />
      <div className="w-16 shrink-0 text-right leading-tight">
        <span className={`text-sm font-semibold leading-tight whitespace-nowrap tabular-nums ${pctColor}`}>
          {pct >= 0 ? '+' : ''}{pct.toFixed(2)}%
        </span>
      </div>
      <span className="w-4 shrink-0" aria-hidden />
    </div>
  );
}

function PortfolioListRow({
  portfolio,
  displayValue,
  displayChange,
  displayChangePercent,
  shouldBlurValues,
  restrictedAllocOnly,
  rank,
  rankedCount,
  drivers,
  onOpenTicker,
}: PortfolioListRowProps) {
  // Count the dollar total up to its fresh figure when prices refetch (focus /
  // visibility / poll). Standalone useCountUp — NOT usePeakReveal: the row is a
  // single tap target to the detail page, so there's no tap-to-reveal 52w-peak
  // here (that easter egg lives only on the detail page). On first paint it sits
  // at the real value (no count-from-zero); the tween only fires when a refresh
  // changes displayValue, which is what makes the landing numbers feel live.
  const animatedValue = useCountUp(displayValue);
  // Top-3 podium: 🥇/🥈/🥉 medal emoji for 1st/2nd/3rd, shown as a badge right
  // after the name (there's no leading rank column — names are left-aligned and
  // lead each row). Gated on ≥2 ranked rows (a board of one isn't a
  // leaderboard); below that, and for ranks 4+/unranked rows, no medal shows.
  // (rank 2 only exists when count ≥2, rank 3 when ≥3, so the single showPodium
  // gate suffices for all three.)
  const showPodium = rankedCount >= 2;
  const medal =
    showPodium && rank === 1
      ? { emoji: '🥇', label: 'Top today' }
      : showPodium && rank === 2
      ? { emoji: '🥈', label: '2nd today' }
      : showPodium && rank === 3
      ? { emoji: '🥉', label: '3rd today' }
      : null;
  const pct = displayChangePercent;
  const hasPct = pct !== null;
  const pctColor = !hasPct
    ? 'text-text-secondary'
    : pct! >= 0
    ? 'text-positive'
    : 'text-negative';

  const showDrivers =
    !shouldBlurValues && !restrictedAllocOnly && !!drivers && drivers.length > 0 && !!onOpenTicker;

  return (
    // One row, the whole thing a tap target (the per-row "View" button is gone,
    // replaced by a trailing chevron). For the signed-in owner's own row, an
    // optional compact `Drivers:` sub-row sits beneath the link so tapping a
    // ticker chip opens TickerDetailModal without leaving /.
    <div className={showDrivers ? 'bg-accent/[0.04]' : undefined}>
    <Link
      to={`/${portfolio.id}`}
      aria-label={`View ${portfolio.id.toUpperCase()} portfolio`}
      className="flex items-start justify-between pl-3 pr-4 py-1.5 transition-colors hover:bg-card-hover"
    >
      {/* Handle + medal — the name leads each row (left-aligned, no preceding
          rank column) with the top-3 podium medal sitting as a badge right after
          it. The container is `w-22` (88px) and shrink-0 so it occupies a
          constant slot at the row's left edge and the four columns stay aligned
          across rows under the row's `justify-between` even spacing. The name is
          `whitespace-nowrap` but NOT clipped (no `truncate`/overflow-hidden): a
          handle too wide for the 88px box renders in full and simply overflows to
          the right, spilling into the `justify-between` gap rather than clipping
          to an ellipsis ("BAXTER" no longer becomes "BAX…"). Trade-off: a very
          long handle can run under/past the medal and toward the dollar column,
          since the overflow paints outside the box. The name is text-base (a
          touch bigger than the move line) and leading-tight; the medal is
          shrink-0. items-center pairs name and badge. */}
      <span className="flex w-22 shrink-0 items-center gap-1.5">
        <span className="min-w-0 whitespace-nowrap text-base font-semibold leading-tight text-text-primary">
          {portfolio.id.toUpperCase()}
        </span>
        {medal && (
          <span role="img" aria-label={medal.label} className="shrink-0 text-lg leading-none">
            {medal.emoji}
          </span>
        )}
      </span>

      {/* Dollar column — the absolute total stacked over today's dollar move,
          right-aligned into one clean column. The value dominates (large + bold +
          FULL, un-abbreviated `$4,487,000`) as the headline figure; the dollar
          move sits directly under it (`-$25k`), smaller and color-carrying the
          up/down signal. The percentage used to ride this same line in parens —
          it's now its own column to the right (below), so each line is shorter
          and the row reads as clean columns instead of a "wall of numbers". The
          total counts up to its fresh figure on price refetch (standalone
          useCountUp) but has no tap-to-reveal — that 52w-peak easter egg lives
          only on the detail page, so the whole row is one tap target.
          Fixed width + right-aligned (items-end) so every row's dollars stack
          into one clean right-aligned column; the row's `justify-between` places
          it equidistant from the name and the % column. */}
      <div className="flex w-28 shrink-0 flex-col items-end leading-tight">
        {/* Value — the dominant figure, full and un-abbreviated. */}
        {shouldBlurValues ? (
          <span className="text-lg font-semibold leading-tight text-text-secondary blur-sm select-none">
            $XX,XXX,XXX
          </span>
        ) : restrictedAllocOnly ? (
          // No owner-level access, but allocation_public is ON: hide the $ total
          // (a lock) — the % column is the only figure this viewer sees. The lock
          // lives in a text-lg span (NOT a flex box — a flex container would
          // collapse to the 16px icon) so it inherits the same line-box height as
          // the value span it stands in for, making a locked row exactly as tall
          // as a valued one — no short rows.
          <span className="text-lg leading-tight text-text-secondary" aria-label="Value hidden">
            <Lock className="inline-block w-4 h-4 align-middle" />
          </span>
        ) : (
          <span className="text-lg font-semibold leading-tight whitespace-nowrap text-text-primary">
            {formatCurrency(animatedValue, false)}
          </span>
        )}

        {/* Dollar move — smaller, colored, just the dollars now (`-$25k`); the %
            lives in the next column. `—` for allocation-only rows (the $ move is
            anonymized server-side — never leak it here) and when the move isn't
            known (stale-NAV 1D) or has no anchor (brand-new 30D). */}
        {shouldBlurValues ? (
          <span className="text-sm font-medium leading-tight text-positive blur-sm select-none">
            +$XXk
          </span>
        ) : restrictedAllocOnly ? (
          <span className="text-sm font-medium leading-tight text-text-secondary">—</span>
        ) : displayChange !== null ? (
          <span className={`text-sm font-medium leading-tight whitespace-nowrap ${pctColor}`}>
            {formatCompactChange(displayChange)}
          </span>
        ) : (
          <span className="text-sm font-medium leading-tight text-text-secondary">—</span>
        )}
      </div>

      {/* Percentage column — today's % move, pulled out of the dollar line into
          its own column so each figure reads cleanly. The row's `justify-between`
          places it equidistant between the dollar column and the chevron (no
          `ml-auto` — that would pin it and break the even spacing). NOT
          self-center: it top-aligns with the row (items-start), so its cap-top
          lines up with the name and the dollar value — same text-lg +
          leading-tight as the value, so the three tops sit on one line. Rendered
          at the value's size (text-lg/semibold) so it reads as a co-equal headline
          figure, color-carrying the up/down signal; `—` when the % isn't known
          (unknown 1D move / no 30D anchor). */}
      <div className="w-16 shrink-0 text-right leading-tight">
        {shouldBlurValues ? (
          <span className="text-lg font-semibold leading-tight text-positive blur-sm select-none">+0.00%</span>
        ) : hasPct ? (
          <span className={`text-lg font-semibold leading-tight whitespace-nowrap ${pctColor}`}>
            {pct! >= 0 ? '+' : ''}{pct!.toFixed(2)}%
          </span>
        ) : (
          <span className="text-lg font-semibold leading-tight text-text-secondary">—</span>
        )}
      </div>

      {/* Chevron — the row itself is the tap target; this just signals "opens".
          The row's `justify-between` pins it flush to the right edge as the last
          column (no `ml-auto` needed — that would double up with the spacing).
          Top-aligned like every other column (inherits the row's items-start, no
          self-center) so its top sits on the same line as the name, value, and %.
          Restricted viewers still land on the allocation-only detail page, or hit
          the password prompt — the same destination the old "View" had. */}
      <ChevronRight className="w-4 h-4 shrink-0 text-text-secondary/60" aria-hidden />
    </Link>
    {showDrivers && (
      <div className="px-3 pb-2 -mt-0.5 flex items-center gap-1.5 flex-wrap">
        <span className="text-[11px] text-text-secondary">Drivers:</span>
        {drivers.map((d) => (
          <button
            key={d.ticker}
            type="button"
            onClick={() => onOpenTicker(d.ticker)}
            className="px-1.5 py-[1px] rounded-md text-[11px] font-medium tabular-nums border border-border bg-background hover:bg-card-hover transition-colors"
          >
            <span className="text-accent">{d.ticker}</span>
            <span className={`ml-1 ${d.change >= 0 ? 'text-positive' : 'text-negative'}`}>
              {formatCompactChange(d.change)}
            </span>
          </button>
        ))}
      </div>
    )}
    </div>
  );
}

export function LandingPage() {
  const navigate = useNavigate();
  const { loggedInAs, login, logout, getToken } = useLoggedInPortfolio();
  useLandingViewAnalytics(loggedInAs);
  const { data: pulse, refetch: refetchPulse } = useMarketPulse();
  const { marketStatus } = useExtendedHours();
  // Outside the session, the At Close / After Hours switch (SessionSwitch) can
  // flip this page to regular-close figures. Page-local and in-memory: every
  // visit starts on the extended view, the portfolio page is never affected,
  // and a market-status change (open, close, pre-market start) drops the pick.
  // Reset-during-render is React's documented pattern for this.
  const [atClose, setAtClose] = useState(false);
  const [statusSeen, setStatusSeen] = useState(marketStatus);
  if (statusSeen !== marketStatus) {
    setStatusSeen(marketStatus);
    setAtClose(false);
  }
  const showExtendedHours = marketStatus !== 'open' && !atClose;
  const [showSignIn, setShowSignIn] = useState(false);
  const [showPermissions, setShowPermissions] = useState(false);
  const [showShare, setShowShare] = useState(false);
  // Multi-horizon switcher on the Users tab row (1D · 1W · 30D · ATH).
  // 1D and 30D stay synced with TimeframeContext (UserMenu's 30-Day View); 1W
  // and ATH are landing-local overrides cleared on global timeframe change or
  // returning to the app.
  const { timeframe: globalTimeframe, setTimeframe: setGlobalTimeframe } = useTimeframe();
  const [localView, setLocalView] = useState<'1w' | 'ath' | null>(null);
  const [globalSeen, setGlobalSeen] = useState(globalTimeframe);
  if (globalSeen !== globalTimeframe) {
    setGlobalSeen(globalTimeframe);
    setLocalView(null);
  }
  const timeframe: RowView = localView ?? (globalTimeframe === '30d' ? '30d' : '1d');
  const handleSelectRowView = (next: RowView) => {
    if (next === 'ath' && timeframe !== 'ath') {
      logFeatureEvent('landing:from-ath', undefined, loggedInAs);
    }
    if (next === '1d') {
      setLocalView(null);
      setGlobalTimeframe('day');
    } else if (next === '30d') {
      setLocalView(null);
      setGlobalTimeframe('30d');
    } else {
      setLocalView(next);
    }
  };

  // Shared URL-backed TickerDetailModal (?t=TICKER) serving MoversStrip,
  // MarketPulse, UpcomingEvents, and Personal Drivers from one instance.
  const { openTicker, openDetail, closeDetail } = useTickerDetailParam();

  // Shared list query (same key + fetcher the compare page uses, so the two
  // pages can't poison each other's cache with divergent shapes).
  const { data, isLoading, error, refetch: refetchPortfolios } = usePortfolioList(loggedInAs);

  // Returning to the app (iOS home-screen app resumed, tab refocused) refetches
  // what changes while it's backgrounded — React Query's interval pauses while
  // hidden, so without this the pulse stayed stale until a kill and relaunch.
  // Only `visibilitychange` resets `localView` (matching TimeframeContext) so
  // clicking back from another desktop window (`focus`) doesn't kick the user
  // off 1W/ATH mid-reading.
  useEffect(() => {
    const refetchLanding = () => {
      if (document.visibilityState !== 'visible') return;
      void refetchPortfolios();
      void refetchPulse();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      setLocalView(null);
      refetchLanding();
    };

    window.addEventListener('focus', refetchLanding);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('focus', refetchLanding);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refetchPortfolios, refetchPulse]);

  // Movers for the active price basis, with each row's holders re-ordered for
  // the logged-in viewer: their own handle first, then portfolios shared with
  // them in full (non-public rows the server returned dollar values for), then
  // everyone else — each tier keeping the server's creation order (stable sort).
  // The strip truncates to "AB · CD +4" when space runs out, so without this a
  // viewer often couldn't see their own handle on a name they hold. Public
  // portfolios don't count as "shared" — everyone can see those.
  const movers = useMemo(() => {
    const list =
      (showExtendedHours ? data?.movers?.extended : data?.movers?.regular) ?? [];
    if (!loggedInAs) return list;
    const me = loggedInAs.toLowerCase();
    const sharedWithMe = new Set(
      (data?.portfolios ?? [])
        .filter((p) => p.visibility !== 'public' && p.totalValue !== null)
        .map((p) => p.id.toLowerCase())
    );
    const tier = (handle: string) => {
      const id = handle.toLowerCase();
      return id === me ? 0 : sharedWithMe.has(id) ? 1 : 2;
    };
    return list.map((m) => ({
      ...m,
      holders: [...m.holders].sort((a, b) => tier(a) - tier(b)),
    }));
  }, [data, showExtendedHours, loggedInAs]);

  // MoversStrip renders while it has rows or is still on its first load; when
  // it's hidden (quiet day) the switch drops to the Users tab row instead.
  const moversVisible = movers.length > 0 || isLoading;
  const showSessionSwitch = marketStatus !== 'open';
  const sessionSwitch = showSessionSwitch ? (
    <SessionSwitch
      marketStatus={marketStatus}
      atClose={atClose}
      onChange={(v) => {
        if (v && !atClose) logFeatureEvent('landing:at-close', undefined, loggedInAs);
        setAtClose(v);
      }}
    />
  ) : undefined;

  const portfolios = useMemo(() => {
    const raw = data?.portfolios ?? [];
    if (raw.length === 0) return raw;

    // The list is a leaderboard ranked by TODAY'S MOVE (displayed day-change %),
    // not by portfolio size — a level field among friends, and deliberately not
    // a net-worth ranking. The metric honors the 1D/30D timeframe and the
    // extended-hours basis (see getRankMetric), so the order tracks the same %
    // each row shows and re-sorts when either toggle flips or prices move
    // intraday. The viewer is ranked in place like everyone else (not pinned),
    // so they see their true standing. Rows with no real % — fully-blurred
    // portfolios (no access) and ones whose move isn't known yet — have a null
    // metric and sink to the bottom in created_at (idx) order, which is also the
    // stable tiebreaker for equal percentages. The demo portfolio is always dead
    // last (below even the other unranked rows) — it's a sample, not a player.
    return [...raw]
      .map((p, idx) => ({
        p,
        idx,
        demo: isDemoPortfolio(p),
        metric: getRankMetric(p, showExtendedHours, timeframe),
      }))
      .sort((a, b) => {
        if (a.demo !== b.demo) return a.demo ? 1 : -1;
        if (a.metric === null && b.metric === null) return a.idx - b.idx;
        if (a.metric === null) return 1;
        if (b.metric === null) return -1;
        if (b.metric !== a.metric) return b.metric - a.metric;
        return a.idx - b.idx;
      })
      .map((e) => e.p);
  }, [data, showExtendedHours, timeframe]);

  // Rank by today's move, 1..N over the rows that have a real % (the list is
  // already sorted %-desc, so a running counter matches the displayed order).
  // The viewer is ranked in place like everyone else; null-metric rows stay
  // unranked and render "—".
  const rankById = useMemo(() => {
    const map: Record<string, number> = {};
    let rank = 0;
    for (const p of portfolios) {
      if (getRankMetric(p, showExtendedHours, timeframe) === null) continue;
      map[p.id] = ++rank;
    }
    return map;
  }, [portfolios, showExtendedHours, timeframe]);

  // Get most recent lastUpdated from all portfolios
  const latestUpdate = useMemo(() => {
    if (portfolios.length === 0) return null;
    return portfolios.reduce((latest, p) => {
      if (!p.lastUpdated) return latest;
      const pDate = new Date(p.lastUpdated);
      return !latest || pDate > latest ? pDate : latest;
    }, null as Date | null);
  }, [portfolios]);

  // How many rows have a real % (are ranked). The top-3 podium icons only show
  // when at least two rows qualify — a leaderboard of one isn't a leaderboard.
  const rankedCount = Object.keys(rankById).length;

  // Interleave benchmark par-lines (e.g. S&P 500) into the ranked slice of
  // `portfolios` strictly by % desc, without affecting portfolio ranks/medals.
  const landingBenchmarks = data?.benchmarks;
  const tickerCatalog = data?.tickerCatalog;

  const boardItems = useMemo(() => {
    const activeBenchmarks = (landingBenchmarks ?? [])
      .map((benchmark) => ({
        benchmark,
        pct: getBenchmarkChangePercent(benchmark, showExtendedHours, timeframe),
      }))
      .filter((b): b is { benchmark: LandingBenchmark; pct: number } => b.pct !== null)
      .sort((a, b) => b.pct - a.pct);

    type BoardItem =
      | { kind: 'portfolio'; portfolio: Portfolio }
      | { kind: 'benchmark'; benchmark: LandingBenchmark; pct: number };

    const items: BoardItem[] = [];
    let bIdx = 0;
    for (const portfolio of portfolios) {
      const metric = getRankMetric(portfolio, showExtendedHours, timeframe);
      // Place any benchmarks beating this row (or all remaining benchmarks
      // before unranked/demo rows) ahead of it.
      while (
        bIdx < activeBenchmarks.length &&
        (metric === null || activeBenchmarks[bIdx].pct > metric)
      ) {
        items.push({ kind: 'benchmark', ...activeBenchmarks[bIdx] });
        bIdx++;
      }
      items.push({ kind: 'portfolio', portfolio });
    }
    while (bIdx < activeBenchmarks.length) {
      items.push({ kind: 'benchmark', ...activeBenchmarks[bIdx] });
      bIdx++;
    }
    return items;
  }, [portfolios, landingBenchmarks, showExtendedHours, timeframe]);

  // Known tickers for Pulse inline linking + signed-in user's own allocations
  // for Upcoming earnings "You X%" chips, both derived from `tickerCatalog`.
  const knownTickers = useMemo(() => {
    const set = new Set<string>();
    for (const t of Object.keys(tickerCatalog ?? {})) set.add(t);
    for (const m of movers) set.add(m.ticker);
    return set;
  }, [tickerCatalog, movers]);

  const myAllocations = useMemo(() => {
    if (!loggedInAs || !tickerCatalog) return undefined;
    const me = loggedInAs.toLowerCase();
    const out: Record<string, number> = {};
    for (const [ticker, entry] of Object.entries(tickerCatalog)) {
      const hit = entry.holders.find((h) => h.id.toLowerCase() === me);
      if (hit && hit.allocation > 0) out[ticker] = hit.allocation;
    }
    return out;
  }, [loggedInAs, tickerCatalog]);

  // Resolve the open `?t=TICKER` modal from the shared tickerCatalog (or
  // movers fallback for pre-deploy cached responses).
  const detailSubject = useMemo<TickerDetailSubject | null>(() => {
    if (!openTicker) return null;
    const canonical = canonicalTicker(openTicker.toUpperCase());
    const entry = tickerCatalog?.[canonical];
    if (entry) return catalogEntryToDetailSubject(entry);
    const m = movers.find((x) => canonicalTicker(x.ticker) === canonical);
    if (!m) return null;
    return {
      ticker: m.ticker,
      name: m.name,
      instrumentType: m.instrumentType ?? 'Common Stock',
      currentPrice: m.price,
      previousClose: m.previousClose ?? m.price / (1 + m.changePercent / 100),
      regularMarketPrice: m.regularPrice,
      extendedPrice: m.extendedPrice,
      ...m.fundamentals,
    };
  }, [openTicker, tickerCatalog, movers]);

  const handleSignIn = async (userId: string, password: string) => {
    // Verify credentials via login endpoint — get token back
    const result = await loginToPortfolio(userId, password);

    // Token received, log in (use the canonical id the server returns)
    login(result.portfolioId, result.token, result.expiresAt);
    setShowSignIn(false);
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Header — relative z-20: backdrop-blur already makes this header its
          own stacking context, trapping the UserMenu dropdown's z-50 inside
          it. Without a z-index the context sits at z-auto, so the relative
          z-10 folder tabs below (MoversStrip/UpcomingEvents/Users), being
          later in the DOM, paint over the header — and over the open menu,
          bleeding the "Top movers"/"Upcoming" titles through it. z-20 lifts
          the header (and its menu) above those tabs, below the z-50 modals. */}
      <header className="relative z-20 border-b border-border bg-card/50 backdrop-blur-sm">
        <div className="max-w-4xl mx-auto px-4 py-2 md:py-4">
          <div className="flex items-center justify-between">
            <button
              onClick={() => window.location.reload()}
              className="flex items-center gap-2 md:gap-3 hover:opacity-80 transition-opacity"
            >
              <div className="p-1.5 md:p-2 bg-accent/10 rounded-lg">
                <TrendingUp className="w-6 h-6 text-accent" />
              </div>
              {/* Title + a small "views today" social-proof line stacked beside
                  the icon. The button stays items-center, so with no subtitle
                  (first load / zero / older payload) the title sits vertically
                  centered against the icon exactly as before — no regression.
                  When the count shows, the two-line stack ≈ the icon's height, so
                  the title rises to align near the icon's top line and the count
                  fills the space beneath it. */}
              <div className="flex flex-col items-start leading-tight">
                <h1 className="text-xl font-semibold text-text-primary whitespace-nowrap leading-tight">
                  FolioTracker
                </h1>
                {typeof data?.viewsToday === 'number' && data.viewsToday > 0 && (
                  <span className="mt-0.5 text-xs font-normal text-text-secondary whitespace-nowrap tabular-nums">
                    {data.viewsToday.toLocaleString()} views today
                  </span>
                )}
              </div>
            </button>
            <div className="flex items-center gap-1.5 md:gap-3">
              {loggedInAs ? (
                <UserMenu
                  loggedInAs={loggedInAs}
                  onEdit={() => navigate(`/${loggedInAs}/edit`, { state: { token: getToken() } })}
                  onPermissions={() => setShowPermissions(true)}
                  onShare={() => setShowShare(true)}
                  onLogout={logout}
                  showEditAndPermissions
                />
              ) : (
                // Signed-out counterpart to the UserMenu chip (same shape), so
                // sign-in is visible above the fold on mobile — the bottom
                // Sign in button sits below the whole Users list.
                <button
                  onClick={() => setShowSignIn(true)}
                  className="flex items-center gap-1.5 px-2 sm:px-2.5 py-1 bg-accent/10 rounded-lg hover:bg-accent/15 transition-colors"
                >
                  <LogIn className="hidden sm:block w-3.5 h-3.5 text-accent" />
                  <span className="text-sm font-medium text-accent whitespace-nowrap">Sign in</span>
                </button>
              )}
              <MarketStatusBadge status={marketStatus} />
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-3 md:py-8">
        {error && (
          <div className="bg-accent/10 border border-accent/20 rounded-lg px-4 py-3 text-accent text-sm mb-6">
            {error.message || 'Could not load portfolios'}
          </div>
        )}

        <div className="md:flex md:gap-6">
          {/* Left column: Users table + Create button */}
          <div className="md:flex-1 min-w-0">
            {/* With Extended Hours on, the strip ranks by the extended-session-
                only move whenever the API confirms that basis is live (else it
                serves the regular list, so no label). Overnight, pre-market,
                and after-hours follow the 23/5 market calendar. */}
            <MoversStrip
              movers={movers}
              session={
                showExtendedHours && data?.movers?.extendedBasis === 'extended-only'
                  ? marketStatus === 'overnight'
                    ? 'overnight'
                    : marketStatus === 'pre-market'
                    ? 'pre-market'
                    : 'after-hours'
                  : undefined
              }
              isLoading={isLoading}
              headerAction={sessionSwitch}
              onOpenTicker={openDetail}
            />

            {/* AI market snapshot (public); held tickers auto-link to detail. */}
            <MarketPulse
              latest={pulse}
              knownTickers={knownTickers}
              onOpenTicker={openDetail}
            />

            {/* Upcoming macro releases + held-ticker earnings. Tap a row for
                its stored detail; earnings tickers open the detail sheet and
                tag the signed-in viewer's own portfolio weight. */}
            <UpcomingEvents
              onOpenTicker={openDetail}
              myAllocations={myAllocations}
            />

            {/* Portfolios List — same notepad-tab shell as the movers/pulse/
                upcoming strips above, so they read as a matched stack. A folder tab
                (users icon + "Users") juts from the card's top-left; the rows
                fill the card body below. The timeframe toggle that once lived in
                this header now lives in UserMenu's "30-Day View" row — same
                setting, promoted to a global preference; the From ATH link
                beside the tab is this page's own. */}
            <div aria-label="Tracked portfolios">
              {/* When MoversStrip is hidden outside regular hours, hoist the
                  session switch above the tab bar on mobile (< sm) so it never
                  overflows beside the w-36 Users tab + 1D/1W/30D/ATH toggle at
                  390px while keeping the folder tab glued to the card below. */}
              {!moversVisible && sessionSwitch && (
                <div className="flex justify-end mb-1 sm:hidden">{sessionSwitch}</div>
              )}
              {/* Folder tab jutting from the card's top-left — users icon +
                  label, no bottom border, z-10 so it paints over the card body's
                  top border into one connected notepad-tab shape. Matches the
                  movers/upcoming strips' tabs, including the shared fixed width
                  (w-36) that keeps all three tabs at a constant width. */}
              <div className="flex items-end justify-between gap-2">
                <div className="flex items-end gap-2 min-w-0">
                  <div className="relative z-10 flex w-36 shrink-0 items-center gap-1.5 bg-card border border-border border-b-0 rounded-t-xl px-3 py-1.5">
                    <Users className="w-3.5 h-3.5 text-text-secondary" aria-hidden />
                    <span className="text-[13px] md:text-sm font-semibold text-text-primary whitespace-nowrap">
                      Users
                    </span>
                  </div>
                </div>
                <div className="flex items-end gap-3">
                  {/* Fallback home for the switch on sm+ when the movers strip
                      is hidden (quiet day / early overnight). */}
                  {!moversVisible && sessionSwitch && (
                    <div className="hidden sm:flex items-end">{sessionSwitch}</div>
                  )}
                  {/* Multi-horizon leaderboard toggle: 1D · 1W · 30D · ATH */}
                  <TextToggle
                    label="Users change basis"
                    options={[
                      { label: '1D', value: '1d' as RowView },
                      { label: '1W', value: '1w' as RowView },
                      { label: '30D', value: '30d' as RowView },
                      { label: 'ATH', value: 'ath' as RowView },
                    ]}
                    value={timeframe}
                    onChange={handleSelectRowView}
                  />
                </div>
              </div>

              {/* Card body: top-left squared to line up flush under the tab,
                  pulled up 1px to overlap the tab's missing bottom border.
                  overflow-hidden clips the per-row hover backgrounds to the
                  rounded corners. */}
              <div className="-mt-px bg-card border border-border rounded-3xl rounded-tl-none overflow-hidden">
              {isLoading ? (
                <div className="p-8 text-center text-text-secondary">
                  Loading portfolios...
                </div>
              ) : portfolios.length === 0 ? (
                <div className="p-8 text-center text-text-secondary">
                  No portfolios yet. Be the first to create one!
                </div>
              ) : (
                <div className="divide-y divide-border">
                    {boardItems.map((item) => {
                      if (item.kind === 'benchmark') {
                        return (
                          <BenchmarkListRow
                            key={`bench:${item.benchmark.ticker}`}
                            benchmark={item.benchmark}
                            pct={item.pct}
                          />
                        );
                      }

                      const portfolio = item.portfolio;
                      const isRestricted =
                        portfolio.visibility !== 'public' && portfolio.totalValue === null;
                      const restrictedAllocOnly = isRestricted && portfolio.allocation_public;
                      const shouldBlurValues = isFullyBlurred(portfolio);
                      const displayValue = getDisplayValue(portfolio, showExtendedHours);
                      const displayChangePercent = getDisplayChangePercent(
                        portfolio,
                        showExtendedHours,
                        timeframe,
                      );
                      const displayChange = getDisplayDayChange(
                        portfolio,
                        showExtendedHours,
                        timeframe,
                      );
                      const rank = rankById[portfolio.id] ?? null;
                      const drivers = getOwnerDrivers(portfolio, showExtendedHours, timeframe);

                      return (
                        <PortfolioListRow
                          key={portfolio.id}
                          portfolio={portfolio}
                          displayValue={displayValue}
                          displayChange={displayChange}
                          displayChangePercent={displayChangePercent}
                          shouldBlurValues={shouldBlurValues}
                          restrictedAllocOnly={restrictedAllocOnly}
                          rank={rank}
                          rankedCount={rankedCount}
                          drivers={drivers}
                          onOpenTicker={openDetail}
                        />
                      );
                    })}
                </div>
              )}
              </div>
            </div>

            {/* Auth actions — signed-out only; logging out lives in the
                header UserMenu (a full-width button here was an easy mis-tap
                on mobile). */}
            {!loggedInAs && (
              <div className="flex gap-3 mt-6">
                {data?.canCreate && (
                  <Link
                    to="/create"
                    className="flex items-center justify-center gap-2 flex-1 bg-background hover:bg-card-hover border border-border text-text-primary font-medium py-3 px-4 rounded-xl transition-colors"
                  >
                    <Plus className="w-5 h-5" />
                    Sign up
                  </Link>
                )}
                <button
                  onClick={() => setShowSignIn(true)}
                  className="flex items-center justify-center gap-2 flex-1 bg-background hover:bg-card-hover border border-border text-text-primary font-medium py-3 px-4 rounded-xl transition-colors"
                >
                  <LogIn className="w-5 h-5" />
                  Sign in
                </button>
              </div>
            )}
          </div>

          {/* Right column: Intro blurb */}
          <div className="mt-6 md:mt-0 md:w-64 md:shrink-0">
            <p className="text-text-secondary text-sm font-medium mb-3">A privacy-first social portfolio tracker.</p>
            <ul className="text-text-secondary text-sm space-y-4">
              <li className="flex items-start gap-3">
                <UserPlus className="w-5 h-5 text-accent shrink-0 mt-0.5" />
                <span>Pick a user ID and password. No email or real name needed.</span>
              </li>
              <li className="flex items-start gap-3">
                <Briefcase className="w-5 h-5 text-accent shrink-0 mt-0.5" />
                <span>Enter your current holdings. No transaction history or brokerage link needed.</span>
              </li>
              <li className="flex items-start gap-3">
                <Shield className="w-5 h-5 text-accent shrink-0 mt-0.5" />
                <span>Choose who sees your portfolio: public, private, or invite-only.</span>
              </li>
            </ul>
          </div>
        </div>
      </main>

      {/* Sign In Modal */}
      {showSignIn && (
        <SignInModal
          userIds={portfolios.map((p) => p.id)}
          onConfirm={handleSignIn}
          onCancel={() => setShowSignIn(false)}
        />
      )}

      {/* Permissions Modal */}
      {showPermissions && loggedInAs && (
        <PermissionsModal
          portfolioId={loggedInAs}
          token={getToken() || ''}
          onClose={() => setShowPermissions(false)}
        />
      )}

      {/* Share Modal — same dialog as the portfolio page's menu. Visibility
          comes from the landing list, so it's undefined for a portfolio hidden
          from landing (the modal treats that as still loading). */}
      {showShare && loggedInAs && (
        <ShareModal
          portfolioId={loggedInAs}
          ownerToken={getToken() || ''}
          visibility={data?.portfolios.find((p) => p.id.toLowerCase() === loggedInAs.toLowerCase())?.visibility}
          onClose={() => setShowShare(false)}
        />
      )}

      {/* Unified Ticker Detail Modal for Movers, Pulse, Upcoming & Drivers */}
      {detailSubject && (
        <TickerDetailModal subject={detailSubject} onClose={closeDetail} />
      )}

      {/* Footer */}
      {latestUpdate && (
        <Footer lastUpdated={latestUpdate} />
      )}
    </div>
  );
}
