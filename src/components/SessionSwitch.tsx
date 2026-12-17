import { TextToggle } from './TextToggle';
import type { MarketStatus } from '../types/portfolio';

// Outside the regular session the landing page defaults to extended-hours
// figures; this two-way switch flips it (movers strip, Users rows, ranking) to
// how the day closed. Hidden during the session, when the figures already use
// the live regular price. Before the open the extended side is pre-market; any
// other time (evening, overnight, weekend) it's the last after-hours session.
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
  if (marketStatus === 'open') return null;
  // Extended first: it's the default the page opens on.
  const options = [
    { label: marketStatus === 'pre-market' ? 'Pre-Market' : 'After Hours', value: false },
    { label: 'At Close', value: true },
  ];
  return <TextToggle label="Price basis" options={options} value={atClose} onChange={onChange} />;
}
