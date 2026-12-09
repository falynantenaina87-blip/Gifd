export type NavTab = 'tester' | 'schema' | 'workflows';

interface TopBarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onCopySql: () => void;
  sqlCopied: boolean;
}

export function TopBar({ activeTab, onSelectTab, onCopySql, sqlCopied }: TopBarProps) {
  const navItems: Array<{ id: NavTab; label: string }> = [
    { id: 'tester', label: 'Testeur' },
    { id: 'schema', label: 'Schéma SQL' },
    { id: 'workflows', label: 'Workflows' },
  ];

  return (
    <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 sm:gap-8 px-4 sm:px-6 py-3.5">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('tester');
          }}
          className="text-sm sm:text-lg font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          MediaIndex Worker
        </a>

        <nav aria-label="Navigation principale" className="flex items-center gap-3 sm:gap-6">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 pb-0.5 border-b-2 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600 ${
                  active
                    ? 'border-blue-600 text-slate-900'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="hidden sm:flex items-center shrink-0">
          <button
            type="button"
            onClick={onCopySql}
            className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          >
            {sqlCopied ? 'SQL copié' : 'Copier le SQL'}
          </button>
        </div>
      </div>
    </header>
  );
}
