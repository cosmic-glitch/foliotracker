import { TextToggle } from './TextToggle';
import type { MarketStatus } from '../types/portfolio';

// Outside the regular session the landing page defaults to extended-hours
// figures; this two-way switch flips it (movers strip, Users rows, ranking) to
// how the last regular session closed. Hidden during the regular session, when
// the figures already use the live regular price. Overnight (9 p.m.–3:59 a.m.
// ET) labels the extended side "Overnight", pre-market labels it "Pre-Market",
// and after-hours/closed (8–9 p.m. pause, weekends, holidays) labels it "After
// Hours".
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
  const extendedLabel =
    marketStatus === 'overnight'
      ? 'Overnight'
      : marketStatus === 'pre-market'
      ? 'Pre-Market'
      : 'After Hours';
  // Extended first: it's the default the page opens on.
  const options = [
    { label: extendedLabel, value: false },
    { label: 'At Close', value: true },
  ];
  return <TextToggle label="Price basis" options={options} value={atClose} onChange={onChange} />;
}
