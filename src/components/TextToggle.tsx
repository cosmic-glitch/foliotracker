// Borderless two-option switch for the landing page's tab rows (At Close /
// After Hours on the movers row, Today / From ATH on the Users row): the active
// word is bright with an accent underline, the other muted. Chosen over pills
// (the cards around it are already full of them) and over a bare link (which
// hid the current state). Bottom-aligned to sit on the folder-tab baseline.
export function TextToggle<T extends string | boolean>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { label: string; value: T }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex items-end gap-2.5 sm:gap-3 pb-1 pr-1">
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.label}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className={`border-b-2 pb-0.5 text-xs md:text-[13px] font-medium leading-tight whitespace-nowrap transition-colors ${
              active
                ? 'border-accent text-text-primary'
                : 'border-transparent text-text-secondary hover:text-text-primary'
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
