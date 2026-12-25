import { Fragment, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  TrendingUp,
  Eye,
  Users,
  CalendarDays,
  Globe,
  ArrowLeft,
  Loader2,
  Lock,
  Monitor,
  ChevronDown,
  ChevronRight,
  Link2,
  MousePointerClick,
} from 'lucide-react';
import { Footer } from '../components/Footer';
import { useLoggedInPortfolio } from '../hooks/useLoggedInPortfolio';
import { ANALYTICS_OWNER_ID } from '../lib/auth';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';
const ADMIN_PASSWORD_STORAGE_KEY = 'foliotracker_analytics_admin_password';
const INCLUDE_SELF_STORAGE_KEY = 'foliotracker_analytics_include_self';
// viewer_id of the site owner — excluded from analytics by default so AV's own
// testing views don't skew the numbers.
const SELF_VIEWER_ID = ANALYTICS_OWNER_ID;

function readIncludeSelf(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(INCLUDE_SELF_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function readStoredAdminPassword(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(ADMIN_PASSWORD_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

interface ViewerLocationOccurrence {
  display: string;
  count: number;
  lastSeenAt: string;
}

interface ViewerLocationGroup {
  viewer_id: string;
  locations: ViewerLocationOccurrence[];
}

interface LocationDistributionEntry {
  display: string;
  uniqueIdentities: number;
  totalViews: number;
}

// Mirrors api/_lib/db.ts ShareLinkAccessEntry / ShareLinkAccessGroup. Stats are
// all-time and only count views recorded since share-link attribution shipped.
// Only currently-active links are returned by the server.
interface ShareLinkAccessEntry {
  id: string;
  label: string | null;
  tokenSuffix: string;
  mode: string; // 'full' | 'allocation_only'
  createdAt: string;
  expiresAt: string | null;
  views: number;
  uniqueVisitors: number;
  lastAccessAt: string | null;
  locations: ViewerLocationOccurrence[];
}

interface ShareLinkAccessGroup {
  portfolio_id: string;
  totalViews: number;
  links: ShareLinkAccessEntry[];
}

interface AnalyticsData {
  totalViews: number;
  totalLogins: number;
  uniqueVisitors: number;
  todayViews: number;
  todayLogins: number;
  eventsByDay: { date: string; views: number; logins: number }[];
  viewerLocations: ViewerLocationGroup[];
  anonymousLocations: LocationDistributionEntry[];
  shareLinkAccess: ShareLinkAccessGroup[];
  viewerActivityByDay: {
    viewer_id: string;
    portfolio_id: string;
    lastVisitAt: string;
    dailyCounts: Record<string, number>;
  }[];
  anonymousActivityByDay: {
    identity: string;
    label: string;
    portfolio_id: string;
    lastVisitAt: string;
    dailyCounts: Record<string, number>;
  }[];
  viewerDeviceBreakdown: {
    viewer_id: string;
    desktop: number;
    mobile: number;
    lastDevice?: string | null;
    lastSeenAt?: string | null;
  }[];
  portfolioActivityByDay: {
    portfolio_id: string;
    dailyCounts: Record<string, number>;
  }[];
  // Optional: absent from an API deployed before Feature Usage shipped.
  featureUsage?: FeatureUsage;
}

// Mirrors FeatureUsage in api/_lib/db.ts.
interface FeatureUsage {
  features: {
    event: string;
    loggedInUsers: string[]; // all-time, sorted viewer_ids
    loggedInOpens: number; // all-time
    byPortfolio: Record<string, { opens: number; uniqueVisitors: number }>; // windowed, all visitors
  }[];
  portfolioVisitors: Record<string, number>;
}

function formatRelativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return 'just now';
  const sec = diff / 1000;
  if (sec < 60) return 'just now';
  const min = sec / 60;
  if (min < 60) return `${Math.floor(min)}m ago`;
  const hr = min / 60;
  if (hr < 24) return `${Math.floor(hr)}h ago`;
  const day = hr / 24;
  if (day < 7) return `${Math.floor(day)}d ago`;
  const wk = day / 7;
  if (wk < 4) return `${Math.floor(wk)}w ago`;
  const mo = day / 30;
  return `${Math.floor(mo)}mo ago`;
}

// Either the admin password, or the owner's session token (no password asked).
type AnalyticsCredential = { password: string } | { token: string };

async function fetchAnalytics(
  credential: AnalyticsCredential,
  days: number,
  includeSelf: boolean
): Promise<AnalyticsData> {
  const url = new URL(`${API_BASE_URL}/api/portfolios`, window.location.origin);
  url.searchParams.set('action', 'analytics');
  if ('password' in credential) url.searchParams.set('password', credential.password);
  else url.searchParams.set('token', credential.token);
  url.searchParams.set('days', days.toString());
  if (!includeSelf) {
    url.searchParams.set('excludeViewers', SELF_VIEWER_ID);
  }

  const response = await fetch(url.toString());
  if (response.status === 401) {
    throw new Error('Invalid admin password');
  }
  if (!response.ok) {
    throw new Error('Failed to fetch analytics');
  }
  return response.json();
}

function niceCeil(value: number): number {
  if (value <= 1) return 1;
  const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
  const norm = value / magnitude;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * magnitude;
}

function ViewsPerDayPanel({ data }: { data: { date: string; views: number; logins: number }[] }) {
  const [range, setRange] = useState<7 | 30>(7);

  // Pad the last `range` Pacific days so days with zero views still appear.
  const today = new Date();
  const days = Array.from({ length: range }, (_, i) => {
    const d = new Date(today);
    d.setDate(d.getDate() - i); // newest -> oldest (left -> right)
    const dateStr = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const weekday = d.toLocaleDateString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short',
    });
    const dayNum = d.toLocaleDateString('en-US', {
      timeZone: 'America/Los_Angeles',
      day: 'numeric',
    });
    const tooltip = d.toLocaleDateString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    });
    return { dateStr, weekday, dayNum, tooltip };
  });
  const byDate = new Map(data.map((r) => [r.date, r]));
  const rows = days.map((d) => ({ ...d, views: byDate.get(d.dateStr)?.views ?? 0 }));
  const max = Math.max(...rows.map((r) => r.views), 0);
  const yMax = niceCeil(max);
  const total = rows.reduce((sum, r) => sum + r.views, 0);

  const ticks = [yMax, Math.round((yMax * 3) / 4), Math.round(yMax / 2), Math.round(yMax / 4), 0];

  return (
    <div className="bg-card rounded-2xl border border-border p-6 mb-8">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <CalendarDays className="w-5 h-5 text-text-secondary" />
          <h2 className="text-lg font-semibold text-text-primary">Views per Day</h2>
          <span className="text-sm text-text-secondary">· {total.toLocaleString()} total</span>
        </div>
        <div className="inline-flex rounded-lg border border-border bg-background p-0.5 text-xs">
          {([7, 30] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              className={`px-3 py-1 rounded-md transition-colors ${
                range === r
                  ? 'bg-accent/10 text-accent'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              {r === 7 ? '1w' : '30d'}
            </button>
          ))}
        </div>
      </div>

      <div className="flex">
        {/* Y-axis */}
        <div
          className="flex flex-col justify-between text-xs text-text-secondary tabular-nums pr-2 text-right"
          style={{ height: '12rem' }}
        >
          {ticks.map((t) => (
            <div key={t} className="leading-none">{t.toLocaleString()}</div>
          ))}
        </div>

        {/* Chart area */}
        <div className="flex-1 min-w-0">
          <div
            className="relative flex items-end gap-1 border-l border-b border-border pl-1"
            style={{ height: '12rem' }}
          >
            {/* Horizontal gridlines aligned to y-axis ticks */}
            {ticks.map((_, i) => (
              <div
                key={i}
                className="absolute left-0 right-0 border-t border-border/40 pointer-events-none"
                style={{ top: `${(i / (ticks.length - 1)) * 100}%` }}
              />
            ))}
            {rows.map((row) => (
              <div
                key={row.dateStr}
                title={`${row.tooltip}: ${row.views.toLocaleString()} view${row.views === 1 ? '' : 's'}`}
                className="flex-1 min-w-0 flex items-end justify-center relative z-10"
                style={{ height: '100%' }}
              >
                <div
                  className="w-full bg-accent/70 hover:bg-accent transition-colors rounded-t"
                  style={{ height: `${yMax > 0 ? (row.views / yMax) * 100 : 0}%` }}
                />
              </div>
            ))}
          </div>
          {/* X-axis labels */}
          <div className="flex gap-1 pl-1 mt-1 text-[10px] text-text-secondary tabular-nums">
            {rows.map((row, i) => {
              // For 30d, only show every 5th label so they don't collide.
              const showLabel = range === 7 || i % 5 === 0 || i === rows.length - 1;
              return (
                <div key={row.dateStr} className="flex-1 min-w-0 text-center leading-tight">
                  {showLabel ? (
                    range === 7 ? (
                      <>
                        <div>{row.weekday}</div>
                        <div className="text-text-secondary/60">{row.dayNum}</div>
                      </>
                    ) : (
                      <div>{row.dayNum}</div>
                    )
                  ) : (
                    <>&nbsp;</>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function StatCard({
  icon: Icon,
  label,
  value,
  iconColor,
}: {
  icon: typeof Eye;
  label: string;
  value: number;
  iconColor: string;
}) {
  return (
    <div className="bg-card rounded-xl border border-border p-4">
      <div className="flex items-center gap-3">
        <div className={`p-2 rounded-lg ${iconColor}`}>
          <Icon className="w-5 h-5" />
        </div>
        <div>
          <p className="text-2xl font-bold text-text-primary">{value.toLocaleString()}</p>
          <p className="text-sm text-text-secondary">{label}</p>
        </div>
      </div>
    </div>
  );
}

// Mirrors api/_lib/db.ts: sentinels used when the underlying column is null.
const ANONYMOUS_VIEWER = '(anonymous)';
const LANDING_PORTFOLIO = '(landing)';

function PortfolioPathLink({ portfolioId }: { portfolioId: string }) {
  const path = portfolioId === LANDING_PORTFOLIO ? '/' : `/${portfolioId}`;
  return (
    <Link
      to={path}
      className="text-accent hover:underline"
      onClick={(e) => e.stopPropagation()}
    >
      {path}
    </Link>
  );
}

interface ActivityEntry {
  groupKey: string; // viewer_id or anonymous identity — the row's primary key
  label: string;
  portfolio_id: string;
  lastVisitAt: string;
  dailyCounts: Record<string, number>;
}

// One row per viewer/identity; viewers with multiple portfolios expand into
// per-portfolio sub-rows, mirroring the Visitor Locations drill-down.
function GroupedActivityTable({
  entries,
  groupColumnLabel,
}: {
  entries: ActivityEntry[];
  groupColumnLabel: string;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggle = (groupKey: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  // Generate last 5 days in Pacific timezone (YYYY-MM-DD format for lookup, MMM D for display)
  const last5Days = Array.from({ length: 5 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const displayStr = d.toLocaleDateString('en-US', {
      timeZone: 'America/Los_Angeles',
      month: 'short',
      day: 'numeric'
    });
    return { dateStr, displayStr };
  });

  // Group entries by viewer/identity. Parent rows carry the summed daily counts
  // and the most recent visit; both the groups and their sub-rows are sorted by
  // last visited (most recent first) below, independent of the server's order.
  interface ActivityGroup {
    groupKey: string;
    label: string;
    portfolios: ActivityEntry[];
    lastVisitAt: string;
    dailyCounts: Record<string, number>;
  }
  const groups: ActivityGroup[] = [];
  const byKey = new Map<string, ActivityGroup>();
  for (const entry of entries) {
    let group = byKey.get(entry.groupKey);
    if (!group) {
      group = {
        groupKey: entry.groupKey,
        label: entry.label,
        portfolios: [],
        lastVisitAt: entry.lastVisitAt,
        dailyCounts: {},
      };
      byKey.set(entry.groupKey, group);
      groups.push(group);
    }
    group.portfolios.push(entry);
    if (entry.lastVisitAt > group.lastVisitAt) group.lastVisitAt = entry.lastVisitAt;
    for (const [date, count] of Object.entries(entry.dailyCounts)) {
      group.dailyCounts[date] = (group.dailyCounts[date] || 0) + count;
    }
  }
  for (const group of groups) {
    group.portfolios.sort((a, b) => b.lastVisitAt.localeCompare(a.lastVisitAt));
  }
  // Most-recently-active viewer/identity first, in both panels.
  groups.sort((a, b) => b.lastVisitAt.localeCompare(a.lastVisitAt));

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-text-secondary border-b border-border">
            <th className="pb-2 font-medium w-8"></th>
            <th className="pb-2 font-medium">{groupColumnLabel}</th>
            <th className="pb-2 font-medium">Portfolio</th>
            <th className="pb-2 font-medium">Last Visited</th>
            {last5Days.map(({ dateStr, displayStr }) => (
              <th key={dateStr} className="pb-2 font-medium text-center min-w-[60px]">
                {displayStr}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => {
            const isOpen = expanded.has(group.groupKey);
            const hasMultiple = group.portfolios.length > 1;
            return (
              <Fragment key={group.groupKey}>
                <tr
                  className={`border-b border-border last:border-0 ${hasMultiple ? 'cursor-pointer hover:bg-background/50' : ''}`}
                  onClick={() => hasMultiple && toggle(group.groupKey)}
                >
                  <td className="py-2 text-text-secondary">
                    {hasMultiple ? (
                      isOpen ? (
                        <ChevronDown className="w-4 h-4" />
                      ) : (
                        <ChevronRight className="w-4 h-4" />
                      )
                    ) : null}
                  </td>
                  <td className="py-2 text-text-primary">{group.label}</td>
                  <td className="py-2">
                    {hasMultiple ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-accent/10 text-accent text-xs">
                        {group.portfolios.length} portfolios
                      </span>
                    ) : (
                      <PortfolioPathLink portfolioId={group.portfolios[0].portfolio_id} />
                    )}
                  </td>
                  <td className="py-2 text-text-secondary whitespace-nowrap">
                    {group.lastVisitAt ? formatRelativeTime(group.lastVisitAt) : '—'}
                  </td>
                  {last5Days.map(({ dateStr }) => (
                    <td key={dateStr} className="py-2 text-text-secondary text-center">
                      {group.dailyCounts[dateStr] || '-'}
                    </td>
                  ))}
                </tr>
                {isOpen && hasMultiple
                  ? group.portfolios.map((entry) => (
                      <tr
                        key={`${group.groupKey}|${entry.portfolio_id}`}
                        className="border-b border-border last:border-0 bg-background/30"
                      >
                        <td></td>
                        <td></td>
                        <td className="py-2 text-xs">
                          <PortfolioPathLink portfolioId={entry.portfolio_id} />
                        </td>
                        <td className="py-2 text-text-secondary text-xs whitespace-nowrap">
                          {entry.lastVisitAt ? formatRelativeTime(entry.lastVisitAt) : '—'}
                        </td>
                        {last5Days.map(({ dateStr }) => (
                          <td key={dateStr} className="py-2 text-text-secondary text-xs text-center">
                            {entry.dailyCounts[dateStr] || '-'}
                          </td>
                        ))}
                      </tr>
                    ))
                  : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PortfolioActivityTable({
  data,
}: {
  data: { portfolio_id: string; dailyCounts: Record<string, number> }[];
}) {
  const last5Days = Array.from({ length: 5 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const displayStr = d.toLocaleDateString('en-US', {
      timeZone: 'America/Los_Angeles',
      month: 'short',
      day: 'numeric',
    });
    return { dateStr, displayStr };
  });

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-text-secondary border-b border-border">
            <th className="pb-2 font-medium">Portfolio</th>
            {last5Days.map(({ dateStr, displayStr }) => (
              <th key={dateStr} className="pb-2 font-medium text-center min-w-[60px]">
                {displayStr}
              </th>
            ))}
            <th className="pb-2 font-medium text-right">Total</th>
          </tr>
        </thead>
        <tbody>
          {data.map((row) => {
            const isLanding = row.portfolio_id === LANDING_PORTFOLIO;
            const total = last5Days.reduce(
              (s, { dateStr }) => s + (row.dailyCounts[dateStr] || 0),
              0
            );
            return (
              <tr key={row.portfolio_id} className="border-b border-border last:border-0">
                <td className="py-2">
                  <Link
                    to={isLanding ? '/' : `/${row.portfolio_id}`}
                    className="text-accent hover:underline"
                  >
                    {isLanding ? '/' : `/${row.portfolio_id}`}
                  </Link>
                </td>
                {last5Days.map(({ dateStr }) => (
                  <td key={dateStr} className="py-2 text-text-secondary text-center">
                    {row.dailyCounts[dateStr] || '-'}
                  </td>
                ))}
                <td className="py-2 text-text-primary text-right font-medium">{total}</td>
              </tr>
            );
          })}
          {(() => {
            const dailyTotals = last5Days.map(({ dateStr }) =>
              data.reduce((s, r) => s + (r.dailyCounts[dateStr] || 0), 0)
            );
            const grand = dailyTotals.reduce((s, n) => s + n, 0);
            return (
              <tr className="border-t-2 border-border">
                <td className="py-2 text-text-primary font-semibold">Total</td>
                {last5Days.map(({ dateStr }, i) => (
                  <td
                    key={dateStr}
                    className="py-2 text-text-primary text-center font-semibold"
                  >
                    {dailyTotals[i] || '-'}
                  </td>
                ))}
                <td className="py-2 text-text-primary text-right font-semibold">{grand}</td>
              </tr>
            );
          })()}
        </tbody>
      </table>
    </div>
  );
}

// Display names for FEATURE_EVENTS: [summary label, matrix column header].
const FEATURE_LABELS: Record<string, [string, string]> = {
  'tab:allocation': ['Alloc % tab', 'Alloc %'],
  'tab:valuation': ['PE tab', 'PE'],
  'tab:gains': ['CG tab', 'CG'],
  'tab:news': ['News tab', 'News'],
  'tab:history': ['Changes tab', 'Changes'],
  'page:history': ['History page', 'History'],
  'modal:ticker': ['Ticker detail', 'Ticker'],
  'landing:at-close': ['At Close (landing)', 'At Close'],
  'landing:from-ath': ['From ATH (landing)', 'ATH'],
  'landing:pulse-older': ['Older pulse (landing)', 'Pulse ‹'],
  'landing:movers-more': ['More movers (landing)', 'Movers+'],
};

function FeatureUsagePanel({ data }: { data: FeatureUsage }) {
  const { features, portfolioVisitors } = data;
  const anyOpens =
    features.some((f) => f.loggedInOpens > 0) ||
    features.some((f) => Object.keys(f.byPortfolio).length > 0);

  // Portfolios with at least one feature open, busiest first.
  const opensByPortfolio = new Map<string, number>();
  for (const f of features) {
    for (const [pid, p] of Object.entries(f.byPortfolio)) {
      opensByPortfolio.set(pid, (opensByPortfolio.get(pid) || 0) + p.opens);
    }
  }
  const portfolios = Array.from(opensByPortfolio.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([pid]) => pid);

  if (!anyOpens) {
    return <p className="text-text-secondary text-sm">No feature opens recorded yet</p>;
  }

  return (
    <div className="space-y-6">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-text-secondary border-b border-border">
              <th className="pb-2 font-medium">Feature</th>
              <th className="pb-2 font-medium" title="Logged-in users who have ever opened it">
                Used by
              </th>
              <th className="pb-2 font-medium text-right" title="Total opens by those logged-in users">
                Opens
              </th>
            </tr>
          </thead>
          <tbody>
            {[...features]
              .sort((a, b) => b.loggedInUsers.length - a.loggedInUsers.length || b.loggedInOpens - a.loggedInOpens)
              .map((f) => (
                <tr key={f.event} className="border-b border-border last:border-0">
                  <td className="py-2 pr-4 text-text-primary align-top whitespace-nowrap">{FEATURE_LABELS[f.event]?.[0] ?? f.event}</td>
                  <td className="py-2 pr-4">
                    {f.loggedInUsers.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {f.loggedInUsers.map((u) => (
                          <span
                            key={u}
                            className="px-1.5 py-0.5 rounded bg-border/60 text-text-primary text-xs font-medium"
                          >
                            {u.toUpperCase()}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="text-text-secondary">-</span>
                    )}
                  </td>
                  <td className="py-2 text-text-secondary text-right align-top">{f.loggedInOpens || '-'}</td>
                </tr>
              ))}
          </tbody>
        </table>
        <p className="text-xs text-text-secondary mt-2">
          All-time, logged-in users only (anonymous visitors excluded); follows the Include AV toggle, not the day
          range.
        </p>
      </div>

      <div className="overflow-x-auto">
        <h3 className="text-sm font-medium text-text-secondary mb-2">Opens by portfolio (this range, all visitors)</h3>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-text-secondary border-b border-border">
              <th className="pb-2 font-medium">Portfolio</th>
              <th className="pb-2 font-medium text-right" title="Distinct visitors to the portfolio page">
                Visitors
              </th>
              {features.map((f) => (
                <th key={f.event} className="pb-2 font-medium text-center min-w-[56px]">
                  {FEATURE_LABELS[f.event]?.[1] ?? f.event}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {portfolios.map((pid) => (
              <tr key={pid} className="border-b border-border last:border-0">
                <td className="py-2">
                  <PortfolioPathLink portfolioId={pid} />
                </td>
                <td className="py-2 text-text-secondary text-right">
                  {pid === LANDING_PORTFOLIO ? '-' : portfolioVisitors[pid] || '-'}
                </td>
                {features.map((f) => {
                  const cell = f.byPortfolio[pid];
                  return (
                    <td
                      key={f.event}
                      className="py-2 text-text-secondary text-center"
                      title={cell ? `${cell.opens} opens by ${cell.uniqueVisitors} visitor${cell.uniqueVisitors === 1 ? '' : 's'}` : undefined}
                    >
                      {cell ? cell.opens : '-'}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ViewerLocationsTable({ data }: { data: ViewerLocationGroup[] }) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggle = (viewerId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(viewerId)) next.delete(viewerId);
      else next.add(viewerId);
      return next;
    });
  };

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-text-secondary border-b border-border">
            <th className="pb-2 font-medium w-8"></th>
            <th className="pb-2 font-medium">Viewer</th>
            <th className="pb-2 font-medium">Most Recent</th>
            <th className="pb-2 font-medium">Last Seen</th>
            <th className="pb-2 font-medium text-right">Locations</th>
          </tr>
        </thead>
        <tbody>
          {data.map((row) => {
            const isOpen = expanded.has(row.viewer_id);
            const hasMultiple = row.locations.length > 1;
            const mostRecent = row.locations[0];
            return (
              <Fragment key={row.viewer_id}>
                <tr
                  className={`border-b border-border last:border-0 ${hasMultiple ? 'cursor-pointer hover:bg-background/50' : ''}`}
                  onClick={() => hasMultiple && toggle(row.viewer_id)}
                >
                  <td className="py-2 text-text-secondary">
                    {hasMultiple ? (
                      isOpen ? (
                        <ChevronDown className="w-4 h-4" />
                      ) : (
                        <ChevronRight className="w-4 h-4" />
                      )
                    ) : null}
                  </td>
                  <td className="py-2 text-text-primary font-medium">
                    {row.viewer_id.toUpperCase()}
                  </td>
                  <td className="py-2 text-text-primary">{mostRecent?.display || 'Unknown'}</td>
                  <td className="py-2 text-text-secondary">
                    {mostRecent?.lastSeenAt ? formatRelativeTime(mostRecent.lastSeenAt) : '—'}
                  </td>
                  <td className="py-2 text-text-secondary text-right">
                    {row.locations.length === 1 ? (
                      <span>1</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-accent/10 text-accent text-xs">
                        {row.locations.length}
                      </span>
                    )}
                  </td>
                </tr>
                {isOpen && hasMultiple ? (
                  <tr className="border-b border-border last:border-0 bg-background/30">
                    <td></td>
                    <td colSpan={4} className="py-2 pr-2">
                      <ul className="space-y-1">
                        {row.locations.map((loc) => (
                          <li
                            key={loc.display}
                            className="flex items-center justify-between text-xs"
                          >
                            <span className="text-text-primary">{loc.display}</span>
                            <span className="text-text-secondary">
                              {loc.count} {loc.count === 1 ? 'event' : 'events'} · last{' '}
                              {formatRelativeTime(loc.lastSeenAt)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AnonymousLocationsPanel({ data }: { data: LocationDistributionEntry[] }) {
  if (data.length === 0) {
    return <p className="text-text-secondary text-sm">No anonymous visitors yet</p>;
  }

  const totalIdentities = data.reduce((sum, r) => sum + r.uniqueIdentities, 0);
  const totalViews = data.reduce((sum, r) => sum + r.totalViews, 0);

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-text-secondary border-b border-border">
            <th className="pb-2 font-medium">Location</th>
            <th className="pb-2 font-medium text-right">Identities</th>
            <th className="pb-2 font-medium text-right">Views</th>
            <th className="pb-2 font-medium text-right">% Identities</th>
          </tr>
        </thead>
        <tbody>
          {data.map((row) => {
            const pct = totalIdentities > 0
              ? Math.round((row.uniqueIdentities / totalIdentities) * 100)
              : 0;
            return (
              <tr key={row.display} className="border-b border-border last:border-0">
                <td className="py-2 text-text-primary">{row.display}</td>
                <td className="py-2 text-text-secondary text-right">{row.uniqueIdentities}</td>
                <td className="py-2 text-text-secondary text-right">{row.totalViews}</td>
                <td className="py-2 text-text-secondary text-right">{pct}%</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="text-text-secondary text-xs mt-2">
        {totalIdentities} unique anonymous {totalIdentities === 1 ? 'identity' : 'identities'} ·{' '}
        {totalViews} total {totalViews === 1 ? 'event' : 'events'}
      </p>
    </div>
  );
}

const SHARE_MODE_LABEL: Record<string, string> = {
  full: 'Full',
  allocation_only: 'Allocation',
};

// Per-portfolio sections (mirrors the Visitor Locations layout), each listing the
// portfolio's share links with all-time attributed-view stats. Only currently-active
// links appear (the server drops expired/revoked links), so the panel stays a live
// inventory rather than a graveyard.
function ShareLinkAccessPanel({ data }: { data: ShareLinkAccessGroup[] }) {
  // Expansion keyed by link.id (unique across all portfolios), so one link's
  // location drill-down opens independently of the others.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggle = (linkId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(linkId)) next.delete(linkId);
      else next.add(linkId);
      return next;
    });
  };

  if (data.length === 0) {
    return <p className="text-text-secondary text-sm">No shared-link access yet</p>;
  }
  return (
    <div className="space-y-8">
      {data.map((group) => (
        <section key={group.portfolio_id}>
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-medium text-text-secondary">
              <PortfolioPathLink portfolioId={group.portfolio_id} />
            </h3>
            <span className="text-xs text-text-secondary">
              {group.links.length} {group.links.length === 1 ? 'link' : 'links'} ·{' '}
              {group.totalViews} {group.totalViews === 1 ? 'view' : 'views'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-text-secondary border-b border-border">
                  <th className="pb-2 font-medium w-8"></th>
                  <th className="pb-2 font-medium">Link</th>
                  <th className="pb-2 font-medium">Mode</th>
                  <th className="pb-2 font-medium text-right">Views</th>
                  <th className="pb-2 font-medium text-right">Visitors</th>
                  <th className="pb-2 font-medium text-right">Location</th>
                  <th className="pb-2 font-medium text-right">Last Access</th>
                </tr>
              </thead>
              <tbody>
                {group.links.map((link) => {
                  const isOpen = expanded.has(link.id);
                  const hasLocations = link.locations.length > 0;
                  const topLocation = link.locations[0];
                  return (
                    <Fragment key={link.id}>
                      <tr
                        className={`border-b border-border last:border-0 ${hasLocations ? 'cursor-pointer hover:bg-background/50' : ''}`}
                        onClick={() => hasLocations && toggle(link.id)}
                      >
                        <td className="py-2 text-text-secondary">
                          {hasLocations ? (
                            isOpen ? (
                              <ChevronDown className="w-4 h-4" />
                            ) : (
                              <ChevronRight className="w-4 h-4" />
                            )
                          ) : null}
                        </td>
                        <td className="py-2 text-text-primary">
                          {link.label ? (
                            link.label
                          ) : (
                            <span className="text-text-secondary font-mono text-xs">
                              …{link.tokenSuffix}
                            </span>
                          )}
                        </td>
                        <td className="py-2 text-text-secondary">
                          {SHARE_MODE_LABEL[link.mode] || link.mode}
                        </td>
                        <td className="py-2 text-text-secondary text-right tabular-nums">
                          {link.views}
                        </td>
                        <td className="py-2 text-text-secondary text-right tabular-nums">
                          {link.uniqueVisitors}
                        </td>
                        <td className="py-2 text-text-secondary text-right whitespace-nowrap">
                          {hasLocations ? (
                            <span className="inline-flex items-center justify-end gap-1.5">
                              <span>{topLocation.display}</span>
                              {link.locations.length > 1 && (
                                <span className="px-1.5 py-0.5 rounded-full bg-accent/10 text-accent text-xs">
                                  +{link.locations.length - 1}
                                </span>
                              )}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-2 text-text-secondary text-right whitespace-nowrap">
                          {link.lastAccessAt ? formatRelativeTime(link.lastAccessAt) : '—'}
                        </td>
                      </tr>
                      {isOpen && hasLocations ? (
                        <tr className="border-b border-border last:border-0 bg-background/30">
                          <td></td>
                          <td colSpan={6} className="py-2 pr-2">
                            <ul className="space-y-1">
                              {link.locations.map((loc) => (
                                <li
                                  key={loc.display}
                                  className="flex items-center justify-between text-xs"
                                >
                                  <span className="text-text-primary">{loc.display}</span>
                                  <span className="text-text-secondary">
                                    {loc.count} {loc.count === 1 ? 'view' : 'views'} · last{' '}
                                    {formatRelativeTime(loc.lastSeenAt)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <p className="text-text-secondary text-xs">
        All-time views. Only access recorded since share-link tracking was added is counted.
      </p>
    </div>
  );
}

export function AnalyticsDashboard() {
  const [password, setPassword] = useState('');
  const [storedPassword, setStoredPassword] = useState(() => readStoredAdminPassword());
  const [isAuthenticated, setIsAuthenticated] = useState(() => !!readStoredAdminPassword());
  const [authError, setAuthError] = useState<string | null>(null);
  const [days] = useState(30);
  const [includeSelf, setIncludeSelf] = useState(() => readIncludeSelf());
  // Logged in as the owner: use that session instead of the admin password.
  // A rejected token (revoked session) falls back to the password screen.
  const { loggedInAs, getToken } = useLoggedInPortfolio();
  const [tokenRejected, setTokenRejected] = useState(false);
  const ownerToken =
    !tokenRejected && loggedInAs?.toLowerCase() === ANALYTICS_OWNER_ID ? getToken() : null;
  const credential: AnalyticsCredential | null =
    isAuthenticated && storedPassword ? { password: storedPassword } : ownerToken ? { token: ownerToken } : null;
  const viaSession = !!credential && 'token' in credential;

  const toggleIncludeSelf = () => {
    setIncludeSelf((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(INCLUDE_SELF_STORAGE_KEY, next ? '1' : '0');
      } catch { /* ignore */ }
      return next;
    });
  };

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ['analytics', credential, days, includeSelf],
    queryFn: () => fetchAnalytics(credential!, days, includeSelf),
    enabled: !!credential,
    // No background polling — refetch only when the tab becomes visible again
    refetchOnWindowFocus: 'always',
    retry: false,
  });

  // If a persisted password becomes invalid (e.g., ADMIN_PASSWORD changed server-side),
  // drop it and surface the login screen with the error.
  useEffect(() => {
    if (error instanceof Error && error.message === 'Invalid admin password') {
      if (viaSession) {
        setTokenRejected(true);
        return;
      }
      try { window.localStorage.removeItem(ADMIN_PASSWORD_STORAGE_KEY); } catch { /* ignore */ }
      setStoredPassword('');
      setIsAuthenticated(false);
      setAuthError('Saved password no longer works. Please log in again.');
    }
  }, [error, viaSession]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    try {
      await fetchAnalytics({ password }, days, includeSelf);
      try { window.localStorage.setItem(ADMIN_PASSWORD_STORAGE_KEY, password); } catch { /* ignore */ }
      setStoredPassword(password);
      setIsAuthenticated(true);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authentication failed');
    }
  };

  const handleLogout = () => {
    try { window.localStorage.removeItem(ADMIN_PASSWORD_STORAGE_KEY); } catch { /* ignore */ }
    setIsAuthenticated(false);
    setStoredPassword('');
    setPassword('');
  };

  // Login screen
  if (!credential) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <div className="bg-card border border-border rounded-2xl p-6 w-full max-w-md">
          <div className="flex items-center gap-3 mb-6">
            <div className="p-2 bg-accent/10 rounded-lg">
              <Lock className="w-6 h-6 text-accent" />
            </div>
            <h1 className="text-xl font-semibold text-text-primary">Analytics Dashboard</h1>
          </div>

          <p className="text-text-secondary text-sm mb-6">
            Enter the admin password to view analytics.
          </p>

          <form onSubmit={handleLogin}>
            {authError && (
              <div className="bg-negative/10 border border-negative/20 rounded-lg px-4 py-3 text-negative text-sm mb-4">
                {authError}
              </div>
            )}

            <div className="mb-6">
              <label className="block text-sm font-medium text-text-primary mb-2">
                Admin Password
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter admin password"
                className="w-full bg-background border border-border rounded-lg px-3 py-2 text-text-primary placeholder:text-text-secondary/50 focus:outline-none focus:ring-2 focus:ring-accent"
                required
                autoFocus
              />
            </div>

            <div className="flex gap-3">
              <Link
                to="/"
                className="flex-1 bg-background hover:bg-card-hover border border-border text-text-primary font-medium py-2 px-4 rounded-xl transition-colors text-center"
              >
                Back
              </Link>
              <button
                type="submit"
                disabled={!password}
                className="flex-1 bg-accent hover:bg-accent/90 disabled:opacity-50 text-white font-medium py-2 px-4 rounded-xl transition-colors"
              >
                Login
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  // Dashboard
  return (
    <div className="min-h-screen bg-background">
      {/* Header */}
      <header className="border-b border-border bg-card/50 backdrop-blur-sm">
        <div className="max-w-6xl mx-auto px-4 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <Link
                to="/"
                className="p-2 hover:bg-background rounded-lg transition-colors"
              >
                <ArrowLeft className="w-5 h-5 text-text-secondary" />
              </Link>
              <button
                type="button"
                onClick={() => refetch()}
                disabled={isFetching}
                aria-label="Refresh analytics"
                title="Refresh analytics"
                className="p-2 bg-accent/10 rounded-lg hover:bg-accent/20 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isFetching ? (
                  <Loader2 className="w-6 h-6 text-accent animate-spin" />
                ) : (
                  <TrendingUp className="w-6 h-6 text-accent" />
                )}
              </button>
              <h1 className="text-xl font-semibold text-text-primary">Analytics Dashboard</h1>
            </div>
            <div className="flex items-center gap-4">
              <button
                type="button"
                role="switch"
                aria-checked={includeSelf}
                onClick={toggleIncludeSelf}
                title={includeSelf ? 'AV views included in stats' : 'AV views excluded from stats'}
                className="flex items-center gap-2 text-sm text-text-secondary hover:text-text-primary transition-colors"
              >
                <span
                  className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                    includeSelf ? 'bg-accent' : 'bg-border'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-card shadow transition-transform ${
                      includeSelf ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </span>
                <span>Include AV</span>
              </button>
              {/* Signed in through the owner's session: log out from the
                  site menu instead. */}
              {!viaSession && (
                <button
                  onClick={handleLogout}
                  className="text-sm text-text-secondary hover:text-negative transition-colors"
                >
                  Logout
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-8">
        {isLoading ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 className="w-8 h-8 animate-spin text-accent" />
          </div>
        ) : error ? (
          <div className="bg-negative/10 border border-negative/20 rounded-lg px-4 py-3 text-negative text-sm">
            {error instanceof Error ? error.message : 'Failed to load analytics'}
          </div>
        ) : data ? (
          <>
            {/* Stats Grid */}
            <div className="grid grid-cols-3 gap-4 mb-8">
              <StatCard
                icon={Eye}
                label="Total Views"
                value={data.totalViews}
                iconColor="bg-blue-500/10 text-blue-500"
              />
              <StatCard
                icon={Users}
                label="Unique IPs"
                value={data.uniqueVisitors}
                iconColor="bg-purple-500/10 text-purple-500"
              />
              <StatCard
                icon={CalendarDays}
                label="Views Today"
                value={data.todayViews}
                iconColor="bg-amber-500/10 text-amber-500"
              />
            </div>

            <ViewsPerDayPanel data={data.eventsByDay} />

            {/* Viewer Activity (Logged In) */}
            <div className="bg-card rounded-2xl border border-border p-6 mb-8">
              <div className="flex items-center gap-2 mb-4">
                <Users className="w-5 h-5 text-text-secondary" />
                <h2 className="text-lg font-semibold text-text-primary">Viewer Activity (Logged In)</h2>
              </div>
              {data.viewerActivityByDay.length > 0 ? (
                <GroupedActivityTable
                  groupColumnLabel="Viewer"
                  entries={data.viewerActivityByDay.map((row) => ({
                    groupKey: row.viewer_id,
                    label: row.viewer_id === ANONYMOUS_VIEWER ? row.viewer_id : row.viewer_id.toUpperCase(),
                    portfolio_id: row.portfolio_id,
                    lastVisitAt: row.lastVisitAt,
                    dailyCounts: row.dailyCounts,
                  }))}
                />
              ) : (
                <p className="text-text-secondary text-sm">No logged-in viewer activity yet</p>
              )}
            </div>

            {/* Viewer Activity (Anonymous) */}
            <div className="bg-card rounded-2xl border border-border p-6 mb-8">
              <div className="flex items-center gap-2 mb-4">
                <Users className="w-5 h-5 text-text-secondary" />
                <h2 className="text-lg font-semibold text-text-primary">Viewer Activity (Anonymous)</h2>
                <span className="text-xs text-text-secondary">excludes crawlers</span>
              </div>
              {data.anonymousActivityByDay.length > 0 ? (
                <GroupedActivityTable
                  groupColumnLabel="Identity"
                  entries={data.anonymousActivityByDay.map((row) => ({
                    groupKey: row.identity,
                    label: row.label,
                    portfolio_id: row.portfolio_id,
                    lastVisitAt: row.lastVisitAt,
                    dailyCounts: row.dailyCounts,
                  }))}
                />
              ) : (
                <p className="text-text-secondary text-sm">No anonymous viewer activity yet</p>
              )}
            </div>

            {/* Visitor Locations */}
            <div className="bg-card rounded-2xl border border-border p-6 mb-8">
              <div className="flex items-center gap-2 mb-4">
                <Globe className="w-5 h-5 text-text-secondary" />
                <h2 className="text-lg font-semibold text-text-primary">Visitor Locations</h2>
              </div>

              <div className="space-y-8">
                {/* Logged-in viewer locations */}
                <section>
                  <h3 className="text-sm font-medium text-text-secondary mb-3">Logged-In Viewers</h3>
                  {data.viewerLocations.length > 0 ? (
                    <ViewerLocationsTable data={data.viewerLocations} />
                  ) : (
                    <p className="text-text-secondary text-sm">No logged-in viewer locations yet</p>
                  )}
                </section>

                {/* Anonymous visitor distribution */}
                <section>
                  <h3 className="text-sm font-medium text-text-secondary mb-3">Anonymous Visitors</h3>
                  <AnonymousLocationsPanel data={data.anonymousLocations} />
                </section>
              </div>
            </div>

            {/* Views by Portfolio */}
            <div className="bg-card rounded-2xl border border-border p-6 mb-8">
              <div className="flex items-center gap-2 mb-4">
                <Eye className="w-5 h-5 text-text-secondary" />
                <h2 className="text-lg font-semibold text-text-primary">Views by Portfolio</h2>
              </div>
              {data.portfolioActivityByDay && data.portfolioActivityByDay.length > 0 ? (
                <PortfolioActivityTable data={data.portfolioActivityByDay} />
              ) : (
                <p className="text-text-secondary text-sm">No portfolio views yet</p>
              )}
            </div>

            {/* Feature Usage */}
            <div className="bg-card rounded-2xl border border-border p-6 mb-8">
              <div className="flex items-center gap-2 mb-4">
                <MousePointerClick className="w-5 h-5 text-text-secondary" />
                <h2 className="text-lg font-semibold text-text-primary">Feature Usage</h2>
              </div>
              {data.featureUsage ? (
                <FeatureUsagePanel data={data.featureUsage} />
              ) : (
                <p className="text-text-secondary text-sm">No feature usage data yet</p>
              )}
            </div>

            {/* Shared Link Access */}
            <div className="bg-card rounded-2xl border border-border p-6 mb-8">
              <div className="flex items-center gap-2 mb-4">
                <Link2 className="w-5 h-5 text-text-secondary" />
                <h2 className="text-lg font-semibold text-text-primary">Shared Link Access</h2>
              </div>
              <ShareLinkAccessPanel data={data.shareLinkAccess || []} />
            </div>

            {/* Viewer Device Breakdown */}
            <div className="bg-card rounded-2xl border border-border p-6 mb-8">
              <div className="flex items-center gap-2 mb-4">
                <Monitor className="w-5 h-5 text-text-secondary" />
                <h2 className="text-lg font-semibold text-text-primary">Viewer Devices</h2>
              </div>
              {data.viewerDeviceBreakdown && data.viewerDeviceBreakdown.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border">
                        <th className="text-left py-2 pr-4 text-text-secondary font-medium">Viewer</th>
                        <th className="text-right py-2 px-4 text-text-secondary font-medium">🖥️ Desktop</th>
                        <th className="text-right py-2 px-4 text-text-secondary font-medium">📱 Mobile</th>
                        <th className="text-right py-2 px-4 text-text-secondary font-medium">% Mobile</th>
                        <th className="text-left py-2 pl-4 text-text-secondary font-medium">Latest device</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...data.viewerDeviceBreakdown]
                        .sort((a, b) => {
                          const pa = a.desktop + a.mobile > 0 ? a.mobile / (a.desktop + a.mobile) : 0;
                          const pb = b.desktop + b.mobile > 0 ? b.mobile / (b.desktop + b.mobile) : 0;
                          return pa - pb;
                        })
                        .map((row) => {
                        const isAnon = row.viewer_id === ANONYMOUS_VIEWER;
                        const total = row.desktop + row.mobile;
                        const pctMobile = total > 0 ? Math.round((row.mobile / total) * 100) : 0;
                        return (
                          <tr key={row.viewer_id} className="border-b border-border last:border-0">
                            <td className="py-2 pr-4 text-text-primary">
                              {isAnon ? row.viewer_id : row.viewer_id.toUpperCase()}
                            </td>
                            <td className="text-right py-2 px-4 text-text-secondary">{row.desktop}</td>
                            <td className="text-right py-2 px-4 text-text-secondary">{row.mobile}</td>
                            <td className="text-right py-2 px-4 text-text-secondary">
                              {total > 0 ? `${pctMobile}%` : '—'}
                            </td>
                            <td className="py-2 pl-4 text-text-secondary whitespace-nowrap">
                              {row.lastDevice
                                ? `${row.lastDevice}${row.lastSeenAt ? ` · ${formatRelativeTime(row.lastSeenAt)}` : ''}`
                                : '—'}
                            </td>
                          </tr>
                        );
                      })}
                      {(() => {
                        const totalDesktop = data.viewerDeviceBreakdown.reduce((s, r) => s + r.desktop, 0);
                        const totalMobile = data.viewerDeviceBreakdown.reduce((s, r) => s + r.mobile, 0);
                        const grand = totalDesktop + totalMobile;
                        const pctMobile = grand > 0 ? Math.round((totalMobile / grand) * 100) : 0;
                        return (
                          <tr className="border-t-2 border-border">
                            <td className="py-2 pr-4 text-text-primary font-semibold">Total</td>
                            <td className="text-right py-2 px-4 text-text-primary font-semibold">{totalDesktop}</td>
                            <td className="text-right py-2 px-4 text-text-primary font-semibold">{totalMobile}</td>
                            <td className="text-right py-2 px-4 text-text-primary font-semibold">
                              {grand > 0 ? `${pctMobile}%` : '—'}
                            </td>
                            <td className="py-2 pl-4" />
                          </tr>
                        );
                      })()}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-text-secondary text-sm">No viewer device data yet</p>
              )}
            </div>

          </>
        ) : null}
      </main>

      <Footer lastUpdated={new Date()} />
    </div>
  );
}
