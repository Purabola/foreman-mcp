import { UsagePane } from "./UsagePane";

export function App() {
  return (
    <div className="shell">
      <header className="shell-header">
        <div className="brand">
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="3" width="16" height="16" rx="3" />
            <path d="M7 14l3-4 3 2 3-5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <h1>Foreman</h1>
        </div>
        <span className="crumb">Builder dashboard</span>
      </header>
      <nav className="shell-sidebar" aria-label="Primary">
        <ul>
          <li>
            <a className="nav-item" href="/" aria-current="page">
              Usage
            </a>
          </li>
          <li>
            <span className="nav-item" aria-disabled="true">
              Builders
            </span>
          </li>
          <li>
            <span className="nav-item" aria-disabled="true">
              Plans
            </span>
          </li>
          <li>
            <span className="nav-item" aria-disabled="true">
              Rules
            </span>
          </li>
        </ul>
      </nav>
      <main className="shell-main">
        <UsagePane />
      </main>
    </div>
  );
}
