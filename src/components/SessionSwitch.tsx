import { TextToggle } from './TextToggle';
import type { MarketStatus } from '../types/portfolio';

// Outside the regular session (except overnight) the landing page defaults to
// extended-hours figures; this two-way switch flips it (movers strip, Users
// rows, ranking) to how the day closed. Hidden during the regular session (when
// figures already use the live regular price) and during overnight (9 p.m.–
// 3:59 a.m. ET, when `previousClose` has rolled to the 4 p.m. close so there is
// no regular session for the new trading date yet). Pre-market labels the
// extended side "Pre-Market", and after-hours/closed (8–9 p.m. pause, weekends,
// holidays) labels it "After Hours".
// Lives on the topmost card it affects: the movers tab row, or the Users tab
// row when the movers strip is hidden (quiet day).
export function SessionSwitch({
  marketStatus,
  atClose,
  onChange,
}: {
  marketStatus: MarketStatus;
  atClose: boolean;
  onChange: (atClose: boolean) => void;
}) {
  if (marketStatus === 'open' || marketStatus === 'overnight') return null;
  const extendedLabel = marketStatus === 'pre-market' ? 'Pre-Market' : 'After Hours';
  // Extended first: it's the default the page opens on.
  const options = [
    { label: extendedLabel, value: false },
    { label: 'At Close', value: true },
  ];
  return <TextToggle label="Price basis" options={options} value={atClose} onChange={onChange} />;
}
