import { TrendingUp, TrendingDown, Sparkles } from 'lucide-react';
import { formatCurrency, formatChange, formatPercent } from '../utils/formatters';
import { usePeakReveal } from '../hooks/usePeakReveal';
import type { Timeframe } from '../context/TimeframeContext';

interface TotalValueProps {
  totalValue: number;
  dayChange: number;
  dayChangePercent: number;
  // 30D-window equivalents of dayChange/dayChangePercent. Null while the 30D
  // history is still loading after a fresh toggle to 30D, or when the
  // portfolio has no historical anchor yet.
  thirtyDayChange: number | null;
  thirtyDayChangePercent: number | null;
  // Actual start/end dates ('YYYY-MM-DD') of the 30D window; when a portfolio
  // has <30 days of recorded history, the card labels it "since Nov 20" instead
  // of "past 30 days".
  thirtyDayWindowStart?: string | null;
  thirtyDayWindowEnd?: string | null;
  // From 52W high pair (≤ 0) plus its high's date (null = today is the high)
  // and the first recorded day it looked back to. Null while loading.
  high52wChange?: number | null;
  high52wChangePercent?: number | null;
  high52wDate?: string | null;
  high52wSince?: string | null;
  totalGain: number | null;
  totalGainPercent: number | null;
  peakPotentialValue: number;
  // Drives which change pair (today / past 30 days / from 52W high) drives the
  // right-hand card.
  timeframe: Timeframe;
}

const DAY_MS = 86_400_000;
// A full 30-calendar-day window can start 26–30 days back once weekends or a
// 3-day holiday fall on the cutoff. Shorter spans mean the portfolio itself is
// newer than 30 days.
const FULL_30D_MIN_SPAN_DAYS = 26;

function formatThirtyDayLabel(
  start: string | null | undefined,
  end: string | null | undefined,
): string {
  if (!start || !end) return 'past 30 days';
  const startMs = Date.parse(`${start}T12:00:00Z`);
  const endMs = Date.parse(`${end}T12:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 'past 30 days';
  const spanDays = Math.round((endMs - startMs) / DAY_MS);
  if (spanDays >= FULL_30D_MIN_SPAN_DAYS) return 'past 30 days';
  const shortDate = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(startMs));
  return `since ${shortDate}`;
}

// A full 52-week lookback can start a few days late when the cutoff lands on
// a weekend or holiday; anything shorter means the portfolio's recorded
// history is younger than a year, so the label names where it starts.
const FULL_52W_MIN_SPAN_DAYS = 357;

const shortDateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const longDateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

function formatHigh52wLabel(since: string | null | undefined): string {
  if (!since) return 'from 52W high';
  const sinceMs = Date.parse(`${since}T12:00:00Z`);
  if (!Number.isFinite(sinceMs)) return 'from 52W high';
  const spanDays = Math.round((Date.now() - sinceMs) / DAY_MS);
  if (spanDays >= FULL_52W_MIN_SPAN_DAYS) return 'from 52W high';
  return `from high since ${shortDateFmt.format(new Date(sinceMs))}`;
}

function formatHigh52wTitle(date: string | null | undefined): string | undefined {
  if (date === undefined) return undefined;
  if (date === null) return 'At its high today';
  const ms = Date.parse(`${date}T12:00:00Z`);
  return Number.isFinite(ms) ? `High: ${longDateFmt.format(new Date(ms))} close` : undefined;
}

export function TotalValue({
  totalValue,
  dayChange,
  dayChangePercent,
  thirtyDayChange,
  thirtyDayChangePercent,
  thirtyDayWindowStart,
  thirtyDayWindowEnd,
  high52wChange = null,
  high52wChangePercent = null,
  high52wDate,
  high52wSince,
  totalGain,
  totalGainPercent,
  peakPotentialValue,
  timeframe,
}: TotalValueProps) {
  // Pick the active change figures. 30D may be null mid-load → render as a
  // muted dash card so the layout doesn't jump.
  const activeChange =
    timeframe === '30d' ? thirtyDayChange : timeframe === '52w' ? high52wChange : dayChange;
  const activeChangePercent =
    timeframe === '30d'
      ? thirtyDayChangePercent
      : timeframe === '52w'
      ? high52wChangePercent
      : dayChangePercent;
  const activeLabel =
    timeframe === '30d'
      ? formatThirtyDayLabel(thirtyDayWindowStart, thirtyDayWindowEnd)
      : timeframe === '52w'
      ? formatHigh52wLabel(high52wSince)
      : 'today';
  const activeTitle = timeframe === '52w' && high52wChange !== null
    ? formatHigh52wTitle(high52wDate)
    : undefined;
  const hasActiveChange = activeChange !== null && activeChangePercent !== null;

  const isPositive = hasActiveChange ? activeChange! >= 0 : true;
  const DayIcon = isPositive ? TrendingUp : TrendingDown;
  const dayChangeColor = isPositive ? 'text-positive' : 'text-negative';
  const dayBgColor = isPositive ? 'bg-positive/10' : 'bg-negative/10';

  const gainIsPositive = totalGain !== null ? totalGain >= 0 : true;
  const GainIcon = gainIsPositive ? TrendingUp : TrendingDown;
  const gainColor = gainIsPositive ? 'text-positive' : 'text-negative';
  const gainBgColor = gainIsPositive ? 'bg-positive/10' : 'bg-negative/10';

  const { animatedValue, isRevealing, peakDelta, triggerReveal, onKeyDown } = usePeakReveal(
    totalValue,
    peakPotentialValue,
  );

  return (
    <div className="bg-card rounded-2xl px-2.5 py-2 sm:px-6 sm:py-3 md:px-8 md:py-4 border border-border">
      <div className="flex flex-row items-stretch justify-between gap-2 md:gap-4">
        <div
          className="min-w-0 flex-shrink flex items-center cursor-pointer select-none"
          onClick={triggerReveal}
          role="button"
          tabIndex={0}
          onKeyDown={onKeyDown}
        >
          <p className="text-2xl md:text-5xl font-bold text-text-primary tracking-tight">
            {formatCurrency(animatedValue)}
          </p>
        </div>
        {!isRevealing ? (
          <div className="flex flex-row items-stretch gap-1.5 sm:gap-2 md:gap-3">
            {hasActiveChange ? (
              <div title={activeTitle} className={`flex items-center gap-1 sm:gap-1.5 md:gap-3 px-1.5 py-1 sm:px-2.5 sm:py-1.5 md:px-4 md:py-3 rounded-xl ${dayBgColor}`}>
                <DayIcon className={`w-3 h-3 sm:w-3.5 sm:h-3.5 md:w-5 md:h-5 ${dayChangeColor}`} />
                <div className="flex flex-col">
                  <span className={`text-xs sm:text-sm md:text-lg font-semibold ${dayChangeColor}`}>
                    {formatChange(activeChange!, true)}
                  </span>
                  <span className={`text-[10px] sm:text-[11px] md:text-sm ${dayChangeColor}`}>
                    {formatPercent(activeChangePercent!)} {activeLabel}
                  </span>
                </div>
              </div>
            ) : (
              // 30D anchor not yet available (still loading the history series
              // for a fresh toggle, or no historical data at all). Reserve the
              // slot so the layout doesn't shift when the figure resolves.
              <div className="flex items-center gap-1 sm:gap-1.5 md:gap-3 px-1.5 py-1 sm:px-2.5 sm:py-1.5 md:px-4 md:py-3 rounded-xl bg-text-secondary/5">
                <div className="flex flex-col">
                  <span className="text-xs sm:text-sm md:text-lg font-semibold text-text-secondary">
                    —
                  </span>
                  <span className="text-[10px] sm:text-[11px] md:text-sm text-text-secondary">
                    {activeLabel}
                  </span>
                </div>
              </div>
            )}
            {totalGain !== null && totalGainPercent !== null && (
                <div className={`hidden md:flex items-center gap-1 sm:gap-1.5 md:gap-3 px-1.5 py-1 sm:px-2.5 sm:py-1.5 md:px-4 md:py-3 rounded-xl ${gainBgColor}`}>
                  <GainIcon className={`w-3 h-3 sm:w-3.5 sm:h-3.5 md:w-5 md:h-5 ${gainColor}`} />
                  <div className="flex flex-col">
                    <span className={`text-xs sm:text-sm md:text-lg font-semibold ${gainColor}`}>
                      {formatChange(totalGain, true)}
                    </span>
                    <span className={`text-[10px] sm:text-[11px] md:text-sm ${gainColor}`}>
                      unrealized gain
                    </span>
                  </div>
                </div>
            )}
          </div>
        ) : (
          <div className="flex flex-row items-stretch animate-[fadeIn_0.2s_ease-out]">
            <div className="flex items-center gap-1 sm:gap-1.5 md:gap-3 px-1.5 py-1 sm:px-2.5 sm:py-1.5 md:px-4 md:py-3 rounded-xl bg-amber-400/10">
              <Sparkles className="w-3 h-3 sm:w-3.5 sm:h-3.5 md:w-5 md:h-5 text-amber-400" />
              <div className="flex flex-col">
                <span className="text-xs sm:text-sm md:text-lg font-semibold text-amber-400">
                  {formatChange(peakDelta, true)}
                </span>
                <span className="text-[10px] sm:text-[11px] md:text-sm text-amber-400">
                  if all hit 52w high
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
