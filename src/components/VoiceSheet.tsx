import { useEffect, useState } from 'react';
import { Check, Moon, RefreshCw, Search, Square, Volume2, X } from 'lucide-react';
import type { SleepTimerOption, VoiceOption } from '../types/book';
import { STUDIO_VOICES } from '../data/voices';

interface VoiceSheetProps {
  isOpen: boolean;
  selectedVoiceId: string;
  deviceVoices: VoiceOption[];
  previewingVoiceId: string | null;
  playbackRate: number;
  autoAdvancePage: boolean;
  sleepTimer: SleepTimerOption;
  sleepRemainingSeconds: number | null;
  onClose: () => void;
  onSelectVoice: (voice: VoiceOption) => void;
  onPreviewVoice: (voice: VoiceOption) => void;
  onRefreshDeviceVoices: () => void;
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
  deviceVoices,
  previewingVoiceId,
  playbackRate,
  autoAdvancePage,
  sleepTimer,
  sleepRemainingSeconds,
  onClose,
  onSelectVoice,
  onPreviewVoice,
  onRefreshDeviceVoices,
  onChangeRate,
  onToggleAutoAdvance,
  onChangeSleepTimer,
}: VoiceSheetProps) {
  const [voiceQuery, setVoiceQuery] = useState('');
  const [deviceFilter, setDeviceFilter] = useState<'premium' | 'all'>('premium');

  useEffect(() => {
    if (!isOpen) return;
    onRefreshDeviceVoices();
    const retry = window.setTimeout(onRefreshDeviceVoices, 350);
    return () => window.clearTimeout(retry);
  }, [isOpen, onRefreshDeviceVoices]);

  if (!isOpen) return null;

  const premiumDeviceVoices = deviceVoices.filter(
    (v) => v.qualityTier === 'premium' || v.qualityTier === 'enhanced'
  );
  const baseDevicePool = deviceFilter === 'premium' ? premiumDeviceVoices : deviceVoices;
  const trimmedQuery = voiceQuery.trim().toLowerCase();
  const visibleDeviceVoices = trimmedQuery
    ? baseDevicePool.filter(
        (v) =>
          v.name.toLowerCase().includes(trimmedQuery) ||
          v.accent.toLowerCase().includes(trimmedQuery)
      )
    : baseDevicePool;

  const renderVoiceRow = (voice: VoiceOption) => {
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
              <span className="ml-2 text-xs font-normal text-ink-muted">{voice.accent}</span>
            </p>
            <p className="mt-0.5 text-xs text-ink-secondary line-clamp-1">
              {voice.description}
            </p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onPreviewVoice(voice)}
          aria-label={isPreviewing ? `Stop ${voice.name} preview` : `Preview ${voice.name}`}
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
  };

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
            <div className="mb-2 flex items-baseline justify-between">
              <h3 className="text-xs font-medium text-ink-secondary">Natural Voices</h3>
              <span className="text-xs text-ink-muted">Expressive studio narrators</span>
            </div>
            <div className="space-y-1">{STUDIO_VOICES.map(renderVoiceRow)}</div>
          </section>

          {/* Device Voices */}
          <section>
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <h3 className="text-xs font-medium text-ink-secondary">Device Voices</h3>
                <span className="text-xs text-ink-muted tabular-nums">
                  {baseDevicePool.length} shown
                </span>
              </div>
              <button
                type="button"
                onClick={onRefreshDeviceVoices}
                className="inline-flex min-h-[32px] items-center gap-1 rounded-full px-2.5 text-xs font-medium text-accent hover:bg-accent-soft transition-colors whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Refresh</span>
              </button>
            </div>

            <div className="mb-2.5 grid grid-cols-2 gap-1 rounded-xl bg-subtle p-1">
              <button
                type="button"
                onClick={() => setDeviceFilter('premium')}
                className={`min-h-[36px] rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  deviceFilter === 'premium'
                    ? 'bg-elevated text-ink shadow-sm'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                Premium Only ({premiumDeviceVoices.length})
              </button>
              <button
                type="button"
                onClick={() => setDeviceFilter('all')}
                className={`min-h-[36px] rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  deviceFilter === 'all'
                    ? 'bg-elevated text-ink shadow-sm'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                All Device ({deviceVoices.length})
              </button>
            </div>

            {baseDevicePool.length > 6 && (
              <div className="relative mb-2.5">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
                <input
                  type="text"
                  value={voiceQuery}
                  onChange={(e) => setVoiceQuery(e.target.value)}
                  placeholder="Find a voice (e.g. Lee, Ava, Daniel)..."
                  className="h-9 w-full rounded-xl border border-hairline bg-canvas pl-8 pr-3 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </div>
            )}

            {visibleDeviceVoices.length > 0 ? (
              <div className="space-y-1">{visibleDeviceVoices.map(renderVoiceRow)}</div>
            ) : (
              <div className="rounded-xl bg-subtle px-3.5 py-3 text-xs leading-relaxed text-ink-secondary space-y-2">
                {deviceFilter === 'premium' && premiumDeviceVoices.length === 0 ? (
                  <>
                    <p>
                      Your browser isn&apos;t exposing any <strong className="font-medium text-ink">Premium</strong> or <strong className="font-medium text-ink">Enhanced</strong> system voices here.
                    </p>
                    <p>
                      On iPhone, Apple restricts Safari and Home Screen web apps from listing some downloaded Premium voices (only native App Store apps get guaranteed access to all of them). You can use the <strong className="font-medium text-ink">Natural Voices</strong> above or switch to <strong className="font-medium text-ink">All Device</strong>.
                    </p>
                    {deviceVoices.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setDeviceFilter('all')}
                        className="mt-1 inline-flex min-h-[34px] items-center rounded-full bg-elevated px-3.5 text-xs font-medium text-ink border border-hairline hover:bg-canvas transition-colors cursor-pointer"
                      >
                        Show all {deviceVoices.length} device voices
                      </button>
                    )}
                  </>
                ) : (
                  <p>
                    {deviceVoices.length === 0
                      ? 'No device voices reported yet. Tap Refresh or reopen your browser after installing a voice.'
                      : `No device voice matches “${voiceQuery}”.`}
                  </p>
                )}
              </div>
            )}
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
