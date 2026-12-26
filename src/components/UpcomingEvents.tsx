import { Fragment, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { useUpcomingEvents } from '../hooks/useUpcomingEvents';
import { formatEventDate } from '../utils/formatters';
import { canonicalTicker } from '../utils/equivalentTickers';

// How many events the strip shows collapsed (one per row). Kept deliberately
// tight at 1 so the landing page leads with just the single most imminent event
// and stays uncluttered; the rest hide behind the "N more" toggle. The feed is
// ranked date → macro-first → breadth (stamped into `position` by
// scripts/save-events.ts), so the first row is the next thing happening.
const DISPLAY_COUNT = 1;

// Category emoji shown before each event title. Derived here in the component
// (not stored) so the persisted feed stays presentation-free; the generator's
// controlled vocabulary (see scripts/events-prompt.md) makes keyword matching on
// the title reliable. Earnings are typed; macro is matched by the report it names.
// Decorative only — aria-hidden in the render, since the title text carries the
// meaning. Order matters: more specific report keywords are checked first.
function eventEmoji(e: { type: string; title: string }): string {
  if (e.type === 'earnings') return '💰';
  const t = e.title.toLowerCase();
  // Inflation before Fed: titles like "Fed's preferred inflation gauge (PCE)"
  // contain "fed" but are inflation prints, so they must match 📈 first; only an
  // actual rate decision falls through to 🏦.
  if (t.includes('inflation') || t.includes('pce') || t.includes('cpi') || t.includes('ppi')) return '📈';
  if (t.includes('fomc') || t.includes('rate decision') || t.includes('fed')) return '🏦';
  if (t.includes('payroll') || t.includes('jobs') || t.includes('employment') || t.includes('jolts') || t.includes('job opening')) return '💼';
  if (t.includes('gdp') || t.includes('growth')) return '📊';
  if (t.includes('retail')) return '🛍️';
  if (t.includes('manufactur') || t.includes('ism') || t.includes('pmi')) return '🏭';
  if (t.includes('sentiment') || t.includes('confidence')) return '🧭';
  return '📅';
}

// How many holder handles to name inline on an earnings row before collapsing to
// a bare count. Past the cap the label drops the names ("held by 5 holders")
// rather than measuring per-row width the way the movers strip does — the
// generator caps the feed at a dozen events and the title eats most of the line,
// so a deterministic small cap keeps every row one line without a ResizeObserver.
const HOLDER_NAME_CAP = 3;

// The muted "held by …" suffix appended to an earnings title — the portfolio
// handles that own the name, uppercased to match the movers strip ("held by AB,
// CD") and the Users leaderboard. Returns null for macro events (holders === null)
// or an empty holder list, so the caller renders title-only. Up to HOLDER_NAME_CAP
// handles are named; beyond that it collapses to "held by N holders" so a
// widely-held name can't blow the line out.
function holderLabel(holders: string[] | null): string | null {
  if (!holders || holders.length === 0) return null;
  if (holders.length <= HOLDER_NAME_CAP) {
    return `held by ${holders.map((h) => h.toUpperCase()).join(', ')}`;
  }
  return `held by ${holders.length} holders`;
}

// Display title for an earnings row. The generator stores the full company name
// ("Goldman Sachs Q2 earnings") but on the narrow mobile strip that leaves no
// room for the inline "held by …" suffix, so we render the TICKER instead
// ("GS Q2 earnings") — short, and consistent with the movers strip above
// (which is ticker-keyed too). The ticker comes from the event's own
// `tickers` field; we keep the quarter/earnings tail from the stored title
// (format is "<Company> Q# FY## earnings", so everything from "Q#" on) and strip
// any redundant 4-digit year ("Q2 2026 earnings" → "Q2 earnings") so rows read
// uniformly. Falls back to the stored title if there's no ticker or the tail
// doesn't match (generator drift) — never renders an empty/garbled title.
function earningsDisplayParts(e: {
  title: string;
  tickers: string[];
}): { ticker: string | null; rest: string } {
  const ticker = e.tickers[0];
  if (!ticker) return { ticker: null, rest: e.title };
  const tail = e.title.match(/Q\d.*/i)?.[0] ?? 'earnings';
  return { ticker, rest: tail.replace(/\s+20\d{2}/, '') };
}

function formatOwnAllocation(pct: number): string {
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

// "Upcoming" strip below MoversStrip and MarketPulse on the landing page. Same shell
// and the same notepad-tab-with-label + inline expand link (a blue "N more" at
// the bottom-right of the last row) pattern as the movers strip, so the two read
// as a matched pair: what moved / what's coming. A
// folder tab (calendar + "Upcoming") juts from the card's top-left; rows fill
// the full width below. One event per row, rendered as a plain statement:
// date | title. Near-term events (≤ 3 days out) show a terse relative label
// ("Today" / "1 day" / "2 days") in place of the absolute date; further-out
// events keep the "Jun 24" form (see formatEventDate in utils/formatters). All dates
// share one color — deliberately NOT the accent blue, which on this page reads
// as a link (the "N more"/"less" toggle is blue).
//
// Spare by design: no color-coded impact dot. The feed carries no severity
// ranking at all — every macro release on the generator's include list and every
// held ticker's earnings are equal, ordered only by when they land. The strip
// answers "what's coming next?" rather than "what's most severe?", so there is
// nothing for a dot to encode. (`importance` still exists as a column on
// `upcoming_events` and rides through the API, but it is a constant now and
// nothing reads it — see scripts/save-events.ts.)
//
// Earnings rows render the TICKER, not the company name ("GS Q2 earnings", not
// "Goldman Sachs Q2 earnings") via earningsDisplayTitle below — short enough to
// fit the inline holder suffix on one mobile line, and consistent with the
// movers strip above (also ticker-keyed). They carry a muted
// "held by AV, VD" suffix after the title — the portfolio handles that own the
// name (same handles as the movers strip / Users list), via holderLabel above —
// appended inline within the title cell, not as a separate column (see the
// meta-column note below). Macro rows keep their full title and render
// title-only (no holders).
//
// Each title is prefixed with a single category emoji (eventEmoji above) — 🏦
// Fed/rates, 📈 inflation, 💼 jobs, 📊 growth, 🛍️ retail, 🏭 manufacturing, 💰
// earnings. It's a lightweight at-a-glance cue for the kind of event, derived
// from the event (not stored), and is purely decorative (aria-hidden) — it cues
// category, not severity (which the strip deliberately doesn't encode).
//
// No right-column meta: the clock time is deliberately omitted, and the holder
// handles are shown INLINE (appended to the title) rather than in their own
// column. On a narrow (mobile) layout the screen is too cramped for a meta
// column, and — because this is a CSS grid — a meta column would reserve its
// widest cell's width across every row, starving the title column and forcing
// truncation even on macro rows whose meta is empty. Appending "held by …" inside
// the title cell (earnings only) keeps macro rows full-width and only spends
// space on the rows that actually have holders; the cell truncates as one unit,
// so a long holder list clips after the title rather than reserving a column.
//
// Renders nothing when there are no future events (an empty strip would just be
// filler) or on error — it never shows a broken card. While the first load is
// still in flight it holds its space with a skeleton instead, so it doesn't pop
// in above the Users card and shove it down once the feed arrives.
export function UpcomingEvents({
  onOpenTicker,
  myAllocations,
}: {
  onOpenTicker?: (ticker: string) => void;
  myAllocations?: Record<string, number>;
} = {}) {
  const { data, isLoading } = useUpcomingEvents();
  const [expanded, setExpanded] = useState(false);
  const [openDetailId, setOpenDetailId] = useState<string | null>(null);

  // No client-side filter. The feed arrives pre-ranked (date → macro-first →
  // breadth, stored in `position` by save-events.ts) and api/events.ts already
  // drops past dates, so slicing the first DISPLAY_COUNT yields the most
  // imminent events. The rest sit behind the "more" toggle.
  const events = data?.events ?? [];
  const canExpand = events.length > DISPLAY_COUNT;
  const shown = expanded && canExpand ? events : events.slice(0, DISPLAY_COUNT);

  // Folder tab jutting from the card's top-left — calendar + label, no bottom
  // border, z-10 so it paints over the card body's top border into one connected
  // notepad-tab shape. Matches the movers strip's tab, including the shared fixed
  // width (w-36) that keeps all three landing-page tabs at a constant width.
  // Shared by the real strip and the loading skeleton below.
  const tab = (
    <div className="relative z-10 flex w-36 items-center gap-1.5 bg-card border border-border border-b-0 rounded-t-xl px-3 py-1.5">
      <CalendarDays className="w-3.5 h-3.5 text-text-secondary" aria-hidden />
      <span className="text-[13px] md:text-sm font-semibold text-text-primary whitespace-nowrap">
        Upcoming
      </span>
    </div>
  );

  // No events to show: render nothing once the feed has settled empty, but hold
  // the strip's space with a skeleton while the first load is in flight so it
  // doesn't pop in above the Users card and shove it down once the feed arrives.
  // (isLoading is React Query's first-load flag — false on refetch/error, so an
  // empty or errored feed still renders nothing rather than a stuck skeleton.)
  if (shown.length === 0) {
    if (!isLoading) return null;
    return (
      <div className="mb-3 md:mb-6" aria-hidden>
        {tab}
        <div className="-mt-px bg-card border border-border rounded-3xl rounded-tl-none px-4 py-2.5">
          <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1.5 animate-pulse">
            {Array.from({ length: DISPLAY_COUNT }).map((_, i) => (
              <Fragment key={i}>
                <div className="h-3.5 w-16 rounded bg-card-hover" />
                <div className="h-3.5 w-40 rounded bg-card-hover" />
              </Fragment>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="mb-3 md:mb-6"
      aria-label="Upcoming market events"
    >
      {tab}

      {/* Card body: top-left squared to line up flush under the tab, pulled up
          1px to overlap the tab's missing bottom border. */}
      <div className="-mt-px bg-card border border-border rounded-3xl rounded-tl-none px-4 py-2.5">
        {/* date | title — date sizes to content, title takes the rest on a
            single line. Titles are kept short by the generator (≤ 32 chars; see
            events-prompt.md) so they fit one line in this narrow mobile column
            without wrapping. `truncate` is just a backstop for an over-long title
            that slips through — it clips with an ellipsis rather than wrapping to
            a second line (a two-line row was rejected: it makes the strip ragged
            and breaks the matched-pair look with the movers strip above). Both
            event types render the same: a plain title statement, no leading
            impact dot or ticker chip (see the component header). */}
        <div className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5">
          {shown.map((e, i) => {
            const isLast = i === shown.length - 1;
            const dateLabel = formatEventDate(e.date);
            const holders =
              e.type === 'earnings' ? holderLabel(e.holders) : null;
            const earningsParts =
              e.type === 'earnings' ? earningsDisplayParts(e) : null;
            const canonical =
              earningsParts?.ticker ? canonicalTicker(earningsParts.ticker) : null;
            const myPct = canonical ? myAllocations?.[canonical] : undefined;
            const isDetailOpen = openDetailId === e.id;
            const hasDetail = Boolean(e.detail?.trim());
            const detailLine =
              e.time && e.detail && !e.detail.toLowerCase().includes(e.time.toLowerCase())
                ? `${e.time} · ${e.detail}`
                : e.detail;

            const title = (
              <>
                <span className="mr-1.5" aria-hidden>
                  {eventEmoji(e)}
                </span>
                {earningsParts?.ticker ? (
                  <>
                    {onOpenTicker ? (
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          onOpenTicker(canonical!);
                        }}
                        className="inline font-semibold text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
                      >
                        {earningsParts.ticker}
                      </button>
                    ) : (
                      earningsParts.ticker
                    )}{' '}
                    {earningsParts.rest}
                  </>
                ) : (
                  e.title
                )}
                {myPct != null && myPct > 0 && (
                  <span className="ml-1.5 inline-block rounded px-1.5 py-0.5 text-[11px] font-medium leading-none bg-accent/10 text-accent align-baseline">
                    You {formatOwnAllocation(myPct)}
                  </span>
                )}
                {holders && (
                  <span className="ml-2 font-normal text-text-secondary">
                    {holders}
                  </span>
                )}
              </>
            );

            const toggleRowDetail = () => {
              if (!hasDetail) return;
              setOpenDetailId((cur) => (cur === e.id ? null : e.id));
            };

            return (
              <Fragment key={e.id}>
                <span
                  onClick={toggleRowDetail}
                  className={`font-semibold text-text-primary text-sm md:text-[15px] whitespace-nowrap tabular-nums ${
                    hasDetail ? 'cursor-pointer' : ''
                  }`}
                >
                  {dateLabel}
                </span>
                {isLast && canExpand ? (
                  <span className="flex items-baseline justify-between gap-2 min-w-0">
                    <span
                      onClick={toggleRowDetail}
                      role={hasDetail ? 'button' : undefined}
                      tabIndex={hasDetail ? 0 : undefined}
                      onKeyDown={
                        hasDetail
                          ? (ev) => {
                              if (ev.key === 'Enter' || ev.key === ' ') {
                                ev.preventDefault();
                                toggleRowDetail();
                              }
                            }
                          : undefined
                      }
                      aria-expanded={hasDetail ? isDetailOpen : undefined}
                      className={`truncate min-w-0 text-sm md:text-[15px] text-text-primary ${
                        hasDetail ? 'cursor-pointer hover:text-text-primary/85' : ''
                      }`}
                    >
                      {title}
                    </span>
                    <button
                      type="button"
                      onClick={() => setExpanded((x) => !x)}
                      aria-expanded={expanded}
                      aria-label={
                        expanded
                          ? 'Show fewer events'
                          : `Show all ${events.length} events`
                      }
                      className="shrink-0 text-xs font-medium text-accent hover:underline whitespace-nowrap tabular-nums"
                    >
                      {expanded
                        ? 'less'
                        : `${events.length - DISPLAY_COUNT} more`}
                    </button>
                  </span>
                ) : (
                  <span
                    onClick={toggleRowDetail}
                    role={hasDetail ? 'button' : undefined}
                    tabIndex={hasDetail ? 0 : undefined}
                    onKeyDown={
                      hasDetail
                        ? (ev) => {
                            if (ev.key === 'Enter' || ev.key === ' ') {
                              ev.preventDefault();
                              toggleRowDetail();
                            }
                          }
                        : undefined
                    }
                    aria-expanded={hasDetail ? isDetailOpen : undefined}
                    className={`truncate min-w-0 text-sm md:text-[15px] text-text-primary ${
                      hasDetail ? 'cursor-pointer hover:text-text-primary/85' : ''
                    }`}
                  >
                    {title}
                  </span>
                )}
                {isDetailOpen && detailLine && (
                  <p className="col-span-2 -mt-0.5 mb-0.5 text-xs leading-snug text-text-secondary">
                    {detailLine}
                  </p>
                )}
              </Fragment>
            );
          })}
        </div>

      </div>
    </div>
  );
}
