import logo from '../assets/SkillBridge_AI.png';

export default function AuthSplitLayout({
  portalLabel,
  headline,
  description,
  highlights = [],
  onLogoClick,
  children
}) {
  return (
    <main className="min-h-screen w-full bg-[#f8fafc] grid grid-cols-1 lg:grid-cols-12 font-sans">
      {/* Left Brand & Showcase Panel */}
      <aside className="hidden lg:flex lg:col-span-5 xl:col-span-5 bg-gradient-to-br from-[#0a1936] via-[#0e2246] to-[#153166] text-white relative overflow-hidden flex-col justify-between p-10 xl:p-14">
        {/* Subtle Architectural Grid & Ambient Glows */}
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.07]"
          style={{
            backgroundImage: 'linear-gradient(to right, #ffffff 1px, transparent 1px), linear-gradient(to bottom, #ffffff 1px, transparent 1px)',
            backgroundSize: '36px 36px'
          }}
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -top-24 -right-24 h-80 w-80 rounded-full bg-[#f06400]/25 blur-3xl"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -bottom-24 -left-24 h-80 w-80 rounded-full bg-sky-400/20 blur-3xl"
          aria-hidden="true"
        />

        <div className="relative z-10">
          <div
            onClick={onLogoClick}
            className={`inline-flex items-center rounded-xl bg-white px-3.5 py-2 shadow-sm ${onLogoClick ? 'cursor-pointer' : ''}`}
          >
            <img src={logo} alt="SkillBridge" className="h-7 w-auto object-contain" />
          </div>
        </div>

        <div className="relative z-10 space-y-6 my-auto py-8">
          {portalLabel && (
            <span className="inline-flex items-center px-3 py-1 rounded-full text-[11px] font-semibold tracking-wide uppercase bg-white/10 text-orange-300 border border-white/15">
              {portalLabel}
            </span>
          )}
          <div className="space-y-3">
            <h2 className="text-2xl xl:text-3xl font-bold tracking-tight leading-snug text-white">
              {headline}
            </h2>
            <p className="text-sm text-slate-300 leading-relaxed max-w-md">
              {description}
            </p>
          </div>

          {highlights.length > 0 && (
            <ul className="space-y-3 pt-2">
              {highlights.map((item, idx) => (
                <li key={idx} className="flex items-start gap-3 text-xs sm:text-[13px] text-slate-200">
                  <span className="mt-0.5 h-5 w-5 rounded-md bg-[#f06400]/20 border border-[#f06400]/40 text-orange-300 flex items-center justify-center shrink-0 text-[11px] font-bold">
                    ✓
                  </span>
                  <div>
                    <span className="font-semibold text-white block">{item.title}</span>
                    {item.subtitle && (
                      <span className="text-slate-400 text-xs">{item.subtitle}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="relative z-10 text-xs text-slate-400 flex items-center justify-between border-t border-white/10 pt-5">
          <span>SkillBridge Learning Platform</span>
          <span>Secure Access</span>
        </div>
      </aside>

      {/* Right Form Area */}
      <section className="lg:col-span-7 xl:col-span-7 relative overflow-hidden flex flex-col items-center justify-center px-5 py-8 sm:px-8 bg-[#f8fafc]">
        {/* Neat Subtle Dot Matrix & Soft Ambient Corner Accents */}
        <div
          className="pointer-events-none absolute inset-0 opacity-55"
          style={{
            backgroundImage: 'radial-gradient(#cbd5e1 1px, transparent 1px)',
            backgroundSize: '22px 22px'
          }}
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -top-32 right-0 h-80 w-80 rounded-full bg-[#f06400]/10 blur-3xl"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -bottom-32 left-0 h-80 w-80 rounded-full bg-[#0e2246]/10 blur-3xl"
          aria-hidden="true"
        />
        <div className="relative z-10 w-full max-w-[420px] flex flex-col items-center">
          <header className="mb-6 flex flex-col items-center text-center lg:hidden">
            <img
              src={logo}
              alt="SkillBridge"
              onClick={onLogoClick}
              className={`h-8.5 w-auto object-contain ${onLogoClick ? 'cursor-pointer' : ''}`}
            />
          </header>
          {children}
        </div>
      </section>
    </main>
  );
}

