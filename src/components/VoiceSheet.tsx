import { Check, Moon, Square, Volume2, X } from 'lucide-react';
import type { SleepTimerOption, VoiceOption } from '../types/book';
import { NEURAL_VOICES } from '../data/voices';

interface VoiceSheetProps {
  isOpen: boolean;
  selectedVoiceId: string;
  previewingVoiceId: string | null;
  playbackRate: number;
  autoAdvancePage: boolean;
  sleepTimer: SleepTimerOption;
  sleepRemainingSeconds: number | null;
  onClose: () => void;
  onSelectVoice: (voice: VoiceOption) => void;
  onPreviewVoice: (voice: VoiceOption) => void;
  onChangeRate: (rate: number) => void;
  onToggleAutoAdvance: () => void;
  onChangeSleepTimer: (option: SleepTimerOption) => void;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];

const SLEEP_OPTIONS: Array<{ value: SleepTimerOption; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: '15', label: '15 min' },
  { value: '30', label: '30 min' },
  { value: '45', label: '45 min' },
  { value: 'page', label: 'End of page' },
];

function formatRemaining(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function VoiceSheet({
  isOpen,
  selectedVoiceId,
  previewingVoiceId,
  playbackRate,
  autoAdvancePage,
  sleepTimer,
  sleepRemainingSeconds,
  onClose,
  onSelectVoice,
  onPreviewVoice,
  onChangeRate,
  onToggleAutoAdvance,
  onChangeSleepTimer,
}: VoiceSheetProps) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Narration voice and audio controls"
    >
      <div
        className="backdrop-enter absolute inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={onClose}
      />

      <div className="sheet-enter relative z-10 flex max-h-[86dvh] w-full max-w-lg flex-col rounded-t-3xl border border-hairline bg-elevated text-ink shadow-2xl sm:rounded-3xl">
        {/* Grab handle on mobile */}
        <div aria-hidden="true" className="mx-auto mt-2.5 h-1.5 w-10 rounded-full bg-hairline sm:hidden" />

        <div className="flex items-center justify-between border-b border-hairline px-5 py-3.5">
          <h2 className="text-base font-semibold text-ink">Voice &amp; Playback</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close voice settings"
            className="flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="folio-scroll overflow-y-auto px-5 pb-6 pt-4 space-y-6 pb-safe">
          {/* Playback Speed */}
          <section>
            <div className="mb-2.5 flex items-center justify-between">
              <h3 className="text-xs font-medium text-ink-secondary">Reading Speed</h3>
              <span className="font-mono text-xs font-medium text-ink tabular-nums">
                {playbackRate.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}×
              </span>
            </div>
            <div className="grid grid-cols-6 gap-1 rounded-xl bg-subtle p-1">
              {SPEED_OPTIONS.map((rate) => {
                const active = Math.abs(playbackRate - rate) < 0.01;
                return (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => onChangeRate(rate)}
                    className={`min-h-[38px] rounded-lg text-xs font-medium tabular-nums transition-colors whitespace-nowrap cursor-pointer ${
                      active
                        ? 'bg-elevated text-ink shadow-sm'
                        : 'text-ink-secondary hover:text-ink'
                    }`}
                  >
                    {rate === 1 ? '1×' : `${rate}×`}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Natural Voices */}
          <section>
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <h3 className="text-xs font-medium text-ink-secondary">Voices</h3>
              <span className="text-xs text-ink-muted">Natural narrators · Live word sync</span>
            </div>
            <div className="space-y-1">
              {NEURAL_VOICES.map((voice) => {
                const isSelected = voice.id === selectedVoiceId;
                const isPreviewing = previewingVoiceId === voice.id;

                return (
                  <div
                    key={voice.id}
                    className={`flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 transition-colors ${
                      isSelected ? 'bg-accent-soft' : 'hover:bg-subtle'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectVoice(voice)}
                      className="flex min-h-[44px] flex-1 items-center gap-3 text-left cursor-pointer"
                    >
                      <div
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-colors ${
                          isSelected
                            ? 'border-accent bg-accent text-accent-ink'
                            : 'border-hairline bg-canvas text-transparent'
                        }`}
                      >
                        <Check className="h-3.5 w-3.5" strokeWidth={2.5} />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-ink truncate">
                          {voice.name}
                          <span className="ml-2 text-xs font-normal text-ink-muted">
                            {voice.accent}
                          </span>
                        </p>
                        <p className="mt-0.5 text-xs text-ink-secondary line-clamp-1">
                          {voice.description}
                        </p>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => onPreviewVoice(voice)}
                      aria-label={
                        isPreviewing ? `Stop ${voice.name} preview` : `Preview ${voice.name}`
                      }
                      className={`flex h-10 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                        isPreviewing
                          ? 'border-accent bg-accent text-accent-ink'
                          : 'border-hairline bg-elevated text-ink hover:bg-subtle'
                      }`}
                    >
                      {isPreviewing ? (
                        <>
                          <Square className="h-3 w-3 fill-current" />
                          <span>Stop</span>
                        </>
                      ) : (
                        <>
                          <Volume2 className="h-3.5 w-3.5" />
                          <span>Sample</span>
                        </>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Auto Turn & Sleep Timer */}
          <section className="space-y-4 border-t border-hairline pt-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-ink">Turn pages automatically</p>
                <p className="text-xs text-ink-secondary">
                  Continue straight to the next page when finished
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={autoAdvancePage}
                onClick={onToggleAutoAdvance}
                className={`relative h-7 w-12 shrink-0 rounded-full transition-colors cursor-pointer ${
                  autoAdvancePage ? 'bg-accent' : 'bg-subtle'
                }`}
              >
                <span
                  className={`block h-5 w-5 rounded-full bg-white shadow transition-transform duration-200 ${
                    autoAdvancePage ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <Moon className="h-3.5 w-3.5 text-ink-secondary" />
                  <h3 className="text-xs font-medium text-ink-secondary">Sleep Timer</h3>
                </div>
                {sleepRemainingSeconds !== null && (
                  <span className="font-mono text-xs text-accent tabular-nums">
                    {formatRemaining(sleepRemainingSeconds)} left
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {SLEEP_OPTIONS.map((opt) => {
                  const active = sleepTimer === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onChangeSleepTimer(opt.value)}
                      className={`min-h-[38px] rounded-full border px-3.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                        active
                          ? 'border-accent bg-accent text-accent-ink'
                          : 'border-hairline bg-canvas text-ink-secondary hover:text-ink'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
