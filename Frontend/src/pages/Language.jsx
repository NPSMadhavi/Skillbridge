import { useState } from 'react'
import { LANGUAGE_OPTIONS, persistLanguageSelection, readStoredLanguageCode } from '../utils/language'

const languages = LANGUAGE_OPTIONS

const Language = ({ onContinue }) => {
  const [selected, setSelected] = useState(() => {
    const stored = readStoredLanguageCode()
    const match = languages.find((item) => item.value === stored)
    return match?.code || 'EN'
  })

  const handleContinue = () => {
    const language = languages.find((item) => item.code === selected)
    persistLanguageSelection(language?.value || 'en')
    onContinue?.(language)
  }

  return (
    <main className="relative isolate flex min-h-svh w-full items-center justify-center overflow-y-auto px-4 py-8 sm:px-6 lg:px-8">
      <div
        className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_80%_60%_at_50%_0%,var(--color-navy-mid)_0%,var(--color-navy)_60%)]"
        aria-hidden="true"
      />
      <div className="animate-rise-in relative z-10 mx-auto flex w-full max-w-5xl flex-col items-center">
        <header className="mb-8 max-w-2xl text-center sm:mb-10">
          <h1 className="font-display text-[clamp(1.85rem,4vw,2.6rem)] font-bold tracking-[-0.02em] text-white">
            Choose your language
          </h1>
          <p className="mt-3 text-[15px] leading-relaxed text-blue-100 sm:text-base">
            Your lessons and your AI tutor will use it.
          </p>
        </header>

        <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
          {languages.map((language) => {
            const active = selected === language.code
            return (
              <button
                key={language.code}
                type="button"
                onClick={() => setSelected(language.code)}
                className={`flex min-h-[88px] cursor-pointer items-center gap-4 rounded-2xl border px-5 py-4 text-left transition duration-300 ${active
                  ? 'border-orange bg-orange/15 ring-1 ring-orange'
                  : 'border-white/20 bg-white/5 hover:border-white/50 hover:bg-white/10'
                  }`}
                aria-pressed={active}
              >
                <span
                  className={`font-display text-[28px] font-bold tracking-wide transition ${active ? 'text-orange' : 'text-blue-200/70'
                    }`}
                >
                  {language.code}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-display text-[17px] font-semibold text-white">
                    {language.name.replace(/\s*\(.*\)$/, '')}
                  </span>
                  <span
                    className={`truncate text-[14px] ${active ? 'text-orange-200' : 'text-blue-100/80'
                      }`}
                    dir="auto"
                  >
                    {language.native}
                  </span>
                </span>
              </button>
            )
          })}
        </div>

        <button
          type="button"
          onClick={handleContinue}
          className="mt-9 flex cursor-pointer items-center justify-center gap-2 rounded-full border-0 bg-orange px-12 py-3.5 font-display text-base font-bold text-navy transition hover:bg-orange-hot"
        >
          Continue
        </button>
      </div>
    </main>
  )
}

export default Language
