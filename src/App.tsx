import { useEffect, useMemo, useState } from 'react';
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Header,
  TotalValue,
  PerformanceChart,
  HoldingsTable,
  AllocationView,
  ValuationTable,
  CapitalGains,
  NewsSection,
  NewsTicker,
  Footer,
  LoadingSkeleton,
  PermissionsModal,
  ShareModal,
} from './components';
import { PasswordModal } from './components/PasswordModal';
import { HoldingsHistory } from './components/HoldingsHistory';
import { usePortfolioData } from './hooks/usePortfolioData';
import { useBenchmarkSeries } from './hooks/useBenchmarkSeries';
import { useBenchmarks } from './context/BenchmarksContext';
import { useHoldingsHistory, useUpdateHoldingsHistoryEntry, useDeleteHoldingsHistoryEntry } from './hooks/useHoldingsHistory';
import type { HoldingsHistoryPatch } from './hooks/useHoldingsHistory';
import { materialSessions } from './utils/holdingsHistory';
import { useUnlockedPortfolios } from './hooks/useUnlockedPortfolios';
import { useLoggedInPortfolio } from './hooks/useLoggedInPortfolio';
import { useViewAnalytics, logFeatureEvent } from './hooks/useAnalytics';
import { useShareLinks } from './hooks/useShareLinks';
import { loginToPortfolio } from './lib/auth';
import type { Holding } from './types/portfolio';

// Thought experiment: what would the portfolio be worth if every tradeable
// holding hit its 52-week high? Static holdings and holdings with missing
// 52w data contribute their current value unchanged.
function computePeakPotentialTotal(holdings: Holding[]): number {
  return holdings.reduce((sum, h) => {
    if (h.isStatic || h.week52High == null || h.week52High <= 0) {
      return sum + h.value;
    }
    return sum + h.shares * h.week52High;
  }, 0);
}

// Layout used in two cases: (1) a viewer arrived via an allocation-only share
// link, or (2) the viewer lacks owner-level permission on a portfolio whose
// owner opted into public-allocation. `viewSource` lets us pick the right
// banner copy; the layout is otherwise identical.
function AllocationOnlyView({
  holdings,
  viewSource,
}: {
  holdings: Holding[];
  viewSource: 'share_link' | 'restricted';
}) {
  // Same predicate NewsSection uses to decide whether to render itself; we
  // collapse to a single column when it would otherwise be empty.
  const hasNewsContent = holdings.some(
    (h) =>
      !h.isStatic &&
      (h.instrumentType === 'Common Stock' ||
        h.instrumentType === 'American Depositary Receipt'),
  );

  const bannerMessage =
    viewSource === 'share_link'
      ? 'This share link shows allocation only — dollar amounts and individual holdings are hidden.'
      : 'You do not have permissions to see dollar amounts. Showing only allocation percentages.';

  return (
    <>
      <div className="mb-2 px-4 py-2.5 rounded-lg bg-accent/10 border border-accent/20 text-accent text-sm">
        {bannerMessage}
      </div>
      <div
        className={
          hasNewsContent
            ? 'grid grid-cols-1 lg:grid-cols-2 gap-3 md:gap-6 items-start'
            : ''
        }
      >
        <AllocationView holdings={holdings} hideValues />
        {hasNewsContent && <NewsSection holdings={holdings} title="Relevant News" />}
      </div>
    </>
  );
}

function App() {
  const { portfolioId } = useParams<{ portfolioId: string }>();
  const navigate = useNavigate();
  const { unlock, getToken } = useUnlockedPortfolios();
  const { loggedInAs, login, logout, getToken: getLoginToken } = useLoggedInPortfolio();
  const [showEditModal, setShowEditModal] = useState(false);
  const [showPermissionsModal, setShowPermissionsModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [activeTab, setActiveTab] = useState<'holdings' | 'allocation' | 'valuation' | 'gains' | 'news' | 'history'>('holdings');

  // Warm the owner's share-link list now, so the Share dialog opens with it
  // already in place instead of growing once the fetch lands.
  useShareLinks(portfolioId, getLoginToken(), loggedInAs === portfolioId?.toLowerCase());

  // Get stored token if portfolio was previously unlocked OR if logged in as this portfolio
  const storedToken = portfolioId
    ? (getToken(portfolioId) || (loggedInAs === portfolioId.toLowerCase() ? getLoginToken() : null))
    : null;

  // Share token from URL — set when someone visits /portfolioId?share=<token>
  const [searchParams] = useSearchParams();
  const shareToken = searchParams.get('share');

  const {
    data,
    isLoading,
    isHistoryLoading,
    error,
    requiresAuth,
    chartView,
    setChartView,
  } = usePortfolioData(portfolioId || '', storedToken, loggedInAs, shareToken);

  // If the share token was rejected (server returned 401 → React Query threw "Invalid password"),
  // drop the share param from the URL so the normal visibility flow takes over instead of
  // showing the user a stuck "Invalid password" error banner.
  useEffect(() => {
    if (!shareToken) return;
    if (error === 'Invalid password') {
      const url = new URL(window.location.href);
      url.searchParams.delete('share');
      window.location.replace(url.toString());
    }
  }, [shareToken, error]);

  const isAllocationOnly = data?.viewMode === 'allocation_only';

  // Benchmark overlay on the 1D and 30D charts (the viewer's pick from the
  // Customize sheet, BenchmarksContext). The 1D baseline is the holdings'
  // previous close summed directly (flow-adjusted for today's edits — see
  // PortfolioData.previousCloseValue): in the extended-hours view totalValue
  // tracks the live intraday point while totalDayChange doesn't, so their
  // difference isn't the previous close.
  // (30D measures from the chart's first day, which PerformanceChart knows.)
  const { slots: benchmarkSlots } = useBenchmarks();
  const benchmarks = useBenchmarkSeries(
    benchmarkSlots,
    chartView,
    !!data && !isAllocationOnly && chartView !== '52W',
  );
  const previousCloseValue = data?.previousCloseValue ?? null;

  // Changes are visible to anyone who can see dollar values (viewMode 'full'),
  // unless the owner made the tab owner-only (changesHidden); the server
  // applies the same rules, so anyone else gets 403 → [].
  const canViewHistory = !isAllocationOnly && !!data && !isLoading && !data.changesHidden;
  const { data: holdingsHistory, isLoading: isHoldingsHistoryLoading } = useHoldingsHistory(
    portfolioId || '',
    storedToken,
    loggedInAs,
    shareToken,
    canViewHistory
  );
  // The Changes tab renders on first paint for every full-access viewer (an
  // empty state covers portfolios with no material history) rather than
  // popping in when the fetch settles, which shifted the tab row on mobile.
  const historySessions = useMemo(() => materialSessions(holdingsHistory ?? []), [holdingsHistory]);
  // Owners (unlocked or logged in — the same signal that sends Edit straight
  // to the editor) can edit or delete individual entries; the server
  // re-checks the token. Deletion is reached from inside the edit dialog.
  const updateHistoryEntry = useUpdateHoldingsHistoryEntry(portfolioId || '', storedToken);
  const deleteHistoryEntry = useDeleteHoldingsHistoryEntry(portfolioId || '', storedToken);
  const handleUpdateHistoryEntry = storedToken
    ? async (entryId: string, patch: HoldingsHistoryPatch) => {
        await updateHistoryEntry.mutateAsync({ entryId, patch });
      }
    : undefined;
  const handleDeleteHistoryEntry = storedToken
    ? async (entryId: string) => {
        await deleteHistoryEntry.mutateAsync(entryId);
      }
    : undefined;

  // The CG tab only exists when at least one holding carries a cost basis —
  // an "enter a cost basis" empty state would be noise for portfolios that
  // never use the feature. This also enforces the owner-only CG switch: the
  // API strips cost basis for non-owners.
  const hasCostBasis = !!data?.holdings.some((h) => h.costBasis !== null);

  // If the tab disappears out from under us (viewer drops to allocation-only,
  // e.g. on logout; cost bases removed in an edit), fall back to Holdings
  // rather than rendering nothing.
  useEffect(() => {
    if (activeTab === 'history' && !canViewHistory) setActiveTab('holdings');
    if (activeTab === 'gains' && data && !hasCostBasis) setActiveTab('holdings');
  }, [activeTab, canViewHistory, data, hasCostBasis]);

  // Analytics hook - logs views on initial load and tab visibility change.
  // shareToken attributes views that arrived via a share link to that link.
  useViewAnalytics(portfolioId, storedToken, loggedInAs, shareToken);

  // User-initiated tab switch. Logs a feature event for every non-default tab
  // (Feature Usage panel on /analytics); the fallback effect above calls
  // setActiveTab directly so automatic resets are never counted.
  type Tab = typeof activeTab;
  const selectTab = (tab: Tab) => {
    if (tab === activeTab) return;
    setActiveTab(tab);
    if (tab !== 'holdings') logFeatureEvent(`tab:${tab}`, portfolioId, loggedInAs);
  };

  const handleUnlock = async (password: string) => {
    if (!portfolioId) return;

    // Verify password via login endpoint — get token back
    const result = await loginToPortfolio(portfolioId, password);

    // Token received, store it and the hook will refetch
    unlock(portfolioId, result.token, result.expiresAt);
    login(portfolioId, result.token, result.expiresAt);
  };

  const handleEdit = () => {
    if (!portfolioId) return;

    // If we already have a stored token, go directly to edit
    if (storedToken) {
      navigate(`/${portfolioId}/edit`, { state: { token: storedToken } });
    } else {
      // Show password modal
      setShowEditModal(true);
    }
  };

  const handleEditVerify = async (password: string) => {
    if (!portfolioId) return;

    // Verify password via login endpoint — get token back
    const result = await loginToPortfolio(portfolioId, password);

    // Token received, navigate to edit page
    navigate(`/${portfolioId}/edit`, { state: { token: result.token } });
  };

  const handlePermissions = () => {
    if (!portfolioId) return;
    // Only allow permissions if logged in as this portfolio
    if (loggedInAs === portfolioId.toLowerCase()) {
      setShowPermissionsModal(true);
    }
  };

  const handleShare = () => {
    if (!portfolioId) return;
    if (loggedInAs === portfolioId.toLowerCase()) {
      setShowShareModal(true);
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/');
  };

  if (!portfolioId) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center">
          <p className="text-text-secondary mb-4">No portfolio specified</p>
          <Link to="/" className="text-accent hover:underline">Go to home</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header
        marketStatus={data?.marketStatus}
        portfolioId={portfolioId}
        loggedInAs={loggedInAs}
        onEdit={handleEdit}
        onPermissions={handlePermissions}
        onShare={handleShare}
        onLogout={handleLogout}
        showEditAndPermissions={loggedInAs === portfolioId?.toLowerCase()}
      />

      <main className="flex-1 max-w-6xl mx-auto w-full px-4 py-3 md:py-6 space-y-3 md:space-y-6">
        {error && (
          <div className="bg-accent/10 border border-accent/20 rounded-lg px-4 py-3 text-accent text-sm">
            {error}
          </div>
        )}

        {isLoading ? (
          <LoadingSkeleton />
        ) : data ? (
          <>
            {data.staleTickers.length > 0 && (
              <div className="mb-2 px-4 py-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-400 text-sm">
                Some prices may be outdated — live data unavailable for: {data.staleTickers.join(', ')}
              </div>
            )}

            {isAllocationOnly ? (
              <AllocationOnlyView
                holdings={data.holdings}
                viewSource={data.viewSource ?? 'share_link'}
              />
            ) : (
              <>
                <TotalValue
                  totalValue={data.totalValue}
                  dayChange={data.totalDayChange}
                  dayChangePercent={data.totalDayChangePercent}
                  thirtyDayChange={data.totalThirtyDayChange}
                  thirtyDayChangePercent={data.totalThirtyDayChangePercent}
                  thirtyDayWindowStart={data.thirtyDayWindowStart}
                  thirtyDayWindowEnd={data.thirtyDayWindowEnd}
                  high52wChange={data.totalHigh52wChange}
                  high52wChangePercent={data.totalHigh52wChangePercent}
                  high52wDate={data.high52wDate}
                  high52wSince={data.high52wSince}
                  totalGain={data.totalGain}
                  totalGainPercent={data.totalGainPercent}
                  peakPotentialValue={Math.max(
                    computePeakPotentialTotal(data.holdings),
                    data.totalValue,
                  )}
                  timeframe={chartView === '30D' ? '30d' : chartView === '52W' ? '52w' : 'day'}
                />
                {/* 1D/30D is a global setting toggled from UserMenu's
                    "30-Day View" row; nothing inline above the chart. The
                    chart still flips via PerformanceChart's swipe gesture
                    (mobile bonus). */}
                <div className="mb-1 md:mb-3">
                  <PerformanceChart
                    data={data.historicalData}
                    isLoading={isHistoryLoading}
                    chartView={chartView}
                    onViewChange={setChartView}
                    // 52W plots closes restated with later cash flows, so its
                    // live point is the last close moved by today's change.
                    currentValue={chartView === '52W' ? data.high52wLiveValue ?? undefined : data.totalValue}
                    // No fund overlay on the 52W chart (its fund series would
                    // need a year of closes; 6mo is what's fetched).
                    benchmarks={chartView === '52W' ? undefined : benchmarks}
                    highValue={data.high52wValue}
                    previousCloseValue={previousCloseValue}
                  />
                </div>
                <NewsTicker holdings={data.holdings} />
                {/* Tab Navigation */}
                <div className="border-b border-border -mt-2 md:-mt-4">
                  {/* overflow-x-auto: with the CG and Changes tabs visible, seven tabs can
                      exceed narrow (~320px) viewports — scroll instead of wrapping */}
                  <nav className="flex gap-1 overflow-x-auto no-scrollbar">
                    <button
                      onClick={() => selectTab('holdings')}
                      className={`px-2 md:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors border-b-2 -mb-px ${
                        activeTab === 'holdings'
                          ? 'border-accent text-accent'
                          : 'border-transparent text-text-secondary hover:text-text hover:border-border'
                      }`}
                    >
                      Holdings
                    </button>
                    <button
                      onClick={() => selectTab('allocation')}
                      className={`px-2 md:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors border-b-2 -mb-px ${
                        activeTab === 'allocation'
                          ? 'border-accent text-accent'
                          : 'border-transparent text-text-secondary hover:text-text hover:border-border'
                      }`}
                    >
                      Alloc %
                    </button>
                    <button
                      onClick={() => selectTab('valuation')}
                      className={`px-2 md:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors border-b-2 -mb-px ${
                        activeTab === 'valuation'
                          ? 'border-accent text-accent'
                          : 'border-transparent text-text-secondary hover:text-text hover:border-border'
                      }`}
                    >
                      PE
                    </button>
                    {hasCostBasis && (
                      <button
                        onClick={() => selectTab('gains')}
                        title="Unrealized capital gains"
                        className={`px-2 md:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors border-b-2 -mb-px ${
                          activeTab === 'gains'
                            ? 'border-accent text-accent'
                            : 'border-transparent text-text-secondary hover:text-text hover:border-border'
                        }`}
                      >
                        CG
                      </button>
                    )}
                    <button
                      onClick={() => selectTab('news')}
                      className={`px-2 md:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors border-b-2 -mb-px ${
                        activeTab === 'news'
                          ? 'border-accent text-accent'
                          : 'border-transparent text-text-secondary hover:text-text hover:border-border'
                      }`}
                    >
                      News
                    </button>
                    {canViewHistory && (
                      <button
                        onClick={() => selectTab('history')}
                        className={`px-2 md:px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors border-b-2 -mb-px ${
                          activeTab === 'history'
                            ? 'border-accent text-accent'
                            : 'border-transparent text-text-secondary hover:text-text hover:border-border'
                        }`}
                      >
                        Changes
                      </button>
                    )}
                  </nav>
                </div>

                {/* Tab Content */}
                {activeTab === 'holdings' && (
                  <HoldingsTable holdings={data.holdings} />
                )}

                {activeTab === 'gains' && hasCostBasis && (
                  <CapitalGains holdings={data.holdings} />
                )}

                {activeTab === 'allocation' && (
                  <AllocationView holdings={data.holdings} />
                )}

                {activeTab === 'valuation' && (
                  <ValuationTable holdings={data.holdings} />
                )}

                {activeTab === 'news' && (
                  <NewsSection holdings={data.holdings} />
                )}

                {activeTab === 'history' && (
                  <HoldingsHistory
                    sessions={historySessions}
                    isLoading={isHoldingsHistoryLoading}
                    onUpdateEntry={handleUpdateHistoryEntry}
                    onDeleteEntry={handleDeleteHistoryEntry}
                  />
                )}
              </>
            )}
          </>
        ) : null}
      </main>

      {data && (
        <Footer lastUpdated={data.lastUpdated} />
      )}

      {/* Password modal for private portfolios */}
      {requiresAuth && (
        <PasswordModal
          title="Private Portfolio"
          description={`"${portfolioId.toUpperCase()}" is a private portfolio. Enter the password to view details.`}
          confirmLabel="Unlock"
          onConfirm={handleUnlock}
          onCancel={() => navigate('/')}
        />
      )}

      {/* Password modal for editing */}
      {showEditModal && (
        <PasswordModal
          title="Edit Portfolio"
          description="Enter your password to edit this portfolio."
          confirmLabel="Continue"
          onConfirm={handleEditVerify}
          onCancel={() => setShowEditModal(false)}
        />
      )}

      {/* Permissions modal */}
      {showPermissionsModal && portfolioId && loggedInAs === portfolioId.toLowerCase() && (
        <PermissionsModal
          portfolioId={portfolioId}
          token={getLoginToken() || ''}
          onClose={() => setShowPermissionsModal(false)}
        />
      )}

      {/* Share modal */}
      {showShareModal && portfolioId && loggedInAs === portfolioId.toLowerCase() && (
        <ShareModal
          portfolioId={portfolioId}
          ownerToken={getLoginToken() || ''}
          visibility={data?.visibility}
          onClose={() => setShowShareModal(false)}
        />
      )}

    </div>
  );
}

export default App;
