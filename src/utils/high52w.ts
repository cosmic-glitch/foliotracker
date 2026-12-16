// Client mirror of api/_lib/high-52w.ts fromHigh52w (separate build target —
// keep in sync; `npx playwright test high52w` checks parity). The server
// builds the state (a year of cash-flow-adjusted TWR steps, see that file);
// this folds in today's trade-aware move.

export interface High52wPoint {
  date: string;
  value: number; // close restated with later net cash flows
}

export interface High52wState {
  peakDate: string;
  peakIndex: number;
  peakValue: number;
  lastDate: string;
  lastIndex: number;
  lastValue: number;
  since: string;
}

export interface FromHigh52w {
  change: number | null;
  changePercent: number | null;
  highDate: string | null;
  since: string | null;
}

export const EMPTY_FROM_HIGH_52W: FromHigh52w = {
  change: null,
  changePercent: null,
  highDate: null,
  since: null,
};

export function fromHigh52w(
  state: High52wState | null | undefined,
  dayChange: number,
  dayChangePercent: number,
): FromHigh52w {
  if (!state || !Number.isFinite(dayChange) || !Number.isFinite(dayChangePercent)) return EMPTY_FROM_HIGH_52W;
  const indexNow = state.lastIndex * Math.max(1 + dayChangePercent / 100, 1e-4);
  if (!(state.peakIndex > 0) || indexNow >= state.peakIndex) {
    return { change: 0, changePercent: 0, highDate: null, since: state.since };
  }
  return {
    change: Math.min(state.lastValue + dayChange - state.peakValue, 0),
    changePercent: (indexNow / state.peakIndex - 1) * 100,
    highDate: state.peakDate,
    since: state.since,
  };
}
