import { X } from 'lucide-react';
import type { ReaderPreferences, ReaderTheme, ReaderViewMode } from '../types/book';

interface AppearanceSheetProps {
  isOpen: boolean;
  preferences: ReaderPreferences;
  canShowOriginalPage: boolean;
  onClose: () => void;
  onUpdate: (patch: Partial<ReaderPreferences>) => void;
}

const THEMES: Array<{ id: ReaderTheme; label: string; bg: string; text: string }> = [
  { id: 'original', label: 'Original', bg: '#fafaf9', text: '#1a1917' },
  { id: 'quiet', label: 'Quiet', bg: '#ebedf0', text: '#25282e' },
  { id: 'paper', label: 'Paper', bg: '#f5efe3', text: '#2c241b' },
  { id: 'night', label: 'Night', bg: '#141416', text: '#ececef' },
];

export function AppearanceSheet({
  isOpen,
  preferences,
  canShowOriginalPage,
  onClose,
  onUpdate,
}: AppearanceSheetProps) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Reading appearance settings"
    >
      <div
        className="backdrop-enter absolute inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={onClose}
      />

      <div className="sheet-enter relative z-10 w-full max-w-md rounded-t-3xl border border-hairline bg-elevated text-ink shadow-2xl sm:rounded-3xl">
        <div aria-hidden="true" className="mx-auto mt-2.5 h-1.5 w-10 rounded-full bg-hairline sm:hidden" />

        <div className="flex items-center justify-between border-b border-hairline px-5 py-3.5">
          <h2 className="text-base font-semibold text-ink">Themes &amp; Layout</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close appearance settings"
            className="flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="px-5 pb-6 pt-5 space-y-6 pb-safe">
          {/* View Mode */}
          <section>
            <h3 className="mb-2 text-xs font-medium text-ink-secondary">Page View</h3>
            <div
              className={`grid gap-1 rounded-xl bg-subtle p-1 ${
                canShowOriginalPage ? 'grid-cols-3' : 'grid-cols-2'
              }`}
            >
              {(
                canShowOriginalPage
                  ? [
                      { id: 'reading', label: 'Reflowed' },
                      { id: 'continuous', label: 'Continuous' },
                      { id: 'original', label: 'Original PDF' },
                    ]
                  : [
                      { id: 'reading', label: 'Reflowed' },
                      { id: 'continuous', label: 'Continuous' },
                    ]
              ).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => onUpdate({ viewMode: mode.id as ReaderViewMode })}
                  className={`min-h-[40px] rounded-lg px-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    preferences.viewMode === mode.id
                      ? 'bg-elevated text-ink shadow-sm'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>
            {preferences.viewMode === 'continuous' && (
              <p className="mt-2 text-xs leading-relaxed text-ink-muted">
                All pages flow in one continuous scroll of clean text—ideal for reading straight through or using iPhone Speak Screen (two-finger swipe down from the top).
              </p>
            )}
          </section>

          {/* Theme Swatches */}
          <section>
            <h3 className="mb-2.5 text-xs font-medium text-ink-secondary">Theme</h3>
            <div className="grid grid-cols-4 gap-2.5">
              {THEMES.map((t) => {
                const active = preferences.theme === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onUpdate({ theme: t.id })}
                    className={`flex flex-col items-center gap-1.5 rounded-2xl border p-2.5 transition-all cursor-pointer ${
                      active
                        ? 'border-accent ring-1 ring-accent'
                        : 'border-hairline hover:border-ink-muted'
                    }`}
                    style={{ backgroundColor: t.bg, color: t.text }}
                  >
                    <span className="font-serif text-lg font-medium leading-none">Aa</span>
                    <span className="text-[11px] font-medium opacity-80">{t.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Font Family & Size */}
          <section className="space-y-4">
            <div className="grid grid-cols-2 gap-1 rounded-xl bg-subtle p-1">
              <button
                type="button"
                onClick={() => onUpdate({ fontFamily: 'serif' })}
                className={`min-h-[40px] rounded-lg font-serif text-sm font-medium transition-colors cursor-pointer ${
                  preferences.fontFamily === 'serif'
                    ? 'bg-elevated text-ink shadow-sm'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                Serif
              </button>
              <button
                type="button"
                onClick={() => onUpdate({ fontFamily: 'sans' })}
                className={`min-h-[40px] rounded-lg font-sans text-sm font-medium transition-colors cursor-pointer ${
                  preferences.fontFamily === 'sans'
                    ? 'bg-elevated text-ink shadow-sm'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                Sans
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl bg-subtle p-1">
              <button
                type="button"
                onClick={() =>
                  onUpdate({ fontSize: Math.max(15, preferences.fontSize - 1) })
                }
                aria-label="Decrease text size"
                className="flex min-h-[42px] flex-1 items-center justify-center rounded-lg text-sm font-medium text-ink hover:bg-elevated/80 transition-colors cursor-pointer"
              >
                A−
              </button>
              <span className="px-2 font-mono text-xs text-ink-secondary tabular-nums">
                {preferences.fontSize}px
              </span>
              <button
                type="button"
                onClick={() =>
                  onUpdate({ fontSize: Math.min(28, preferences.fontSize + 1) })
                }
                aria-label="Increase text size"
                className="flex min-h-[42px] flex-1 items-center justify-center rounded-lg text-lg font-medium text-ink hover:bg-elevated/80 transition-colors cursor-pointer"
              >
                A+
              </button>
            </div>
          </section>

          {/* Auto-Scroll Toggle */}
          <section className="flex items-center justify-between gap-4 border-t border-hairline pt-4">
            <div>
              <p className="text-sm font-medium text-ink">Follow along while reading</p>
              <p className="text-xs text-ink-secondary">
                Smoothly scroll to keep highlighted text centered
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={preferences.autoScroll}
              onClick={() => onUpdate({ autoScroll: !preferences.autoScroll })}
              className={`relative h-7 w-12 shrink-0 rounded-full transition-colors cursor-pointer ${
                preferences.autoScroll ? 'bg-accent' : 'bg-subtle'
              }`}
            >
              <span
                className={`block h-5 w-5 rounded-full bg-white shadow transition-transform duration-200 ${
                  preferences.autoScroll ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}
