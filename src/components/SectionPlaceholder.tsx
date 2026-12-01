import type { NavItem } from '../data/mockData';

interface SectionPlaceholderProps {
  section: NavItem;
}

export function SectionPlaceholder({ section }: SectionPlaceholderProps) {
  return (
    <section aria-labelledby={`section-${section.id}-heading`} className="space-y-6">
      <div>
        <p className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
          BHARDE.
        </p>
        <h1
          id={`section-${section.id}-heading`}
          className="mt-1 font-[var(--font-heading)] text-3xl font-extrabold tracking-tight text-[var(--text-primary)]"
        >
          {section.heading}
        </h1>
        <p className="mt-2 max-w-lg text-sm leading-relaxed text-[var(--text-secondary)]">
          {section.description}
        </p>
      </div>

      <div className="editorial-card p-5 sm:p-6">
        <p className="text-sm font-medium text-[var(--text-primary)]">
          Coming in the next phase
        </p>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          {section.previewNote}
        </p>
      </div>
    </section>
  );
}
