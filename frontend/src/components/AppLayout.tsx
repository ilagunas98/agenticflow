import { Link, Outlet } from 'react-router-dom';
import { NavRail } from './NavRail';
import { UpdateBadge } from './UpdateBadge';
import { UsageBanner } from './UsageBanner';

function BrandMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="brand-g" x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#8b5cf6" />
          <stop offset="1" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
      <path
        d="M8 22 L14 12 L18 18 L24 8"
        stroke="url(#brand-g)"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <circle cx="8" cy="22" r="2.4" fill="#22d3ee" />
      <circle cx="14" cy="12" r="2.4" fill="#a78bfa" />
      <circle cx="18" cy="18" r="2.4" fill="#a78bfa" />
      <circle cx="24" cy="8" r="2.4" fill="#8b5cf6" />
    </svg>
  );
}

/**
 * The persistent chrome every page renders inside: header (with the plan-usage
 * meters inline) and nav rail. A pathless layout route rather than a data router — the rail
 * needs an `<Outlet/>` and nothing more, and migrating to createBrowserRouter
 * would rewrite the app entry across eight pages that have no tests.
 */
export function AppLayout() {
  return (
    <div className="app-shell">
      <header className="app-header">
        <Link to="/" className="brand">
          <span className="brand-mark">
            <BrandMark />
          </span>
          <span className="brand-word">
            Agentic<span className="flow">Flow</span>
          </span>
        </Link>
        {/* Sits in the header row between the brand and the actions. Renders
            nothing when the server has no plan data to report, in which case
            the header falls back to a plain two-item row. */}
        <UsageBanner />
        <div className="row" style={{ gap: 'var(--space-3)' }}>
          {/* Renders nothing when there's nothing waiting, so the header
              stays quiet on an up-to-date server. */}
          <UpdateBadge />
          <Link to="/submit" className="btn btn-primary btn-sm">
            + Feature
          </Link>
        </div>
      </header>
      <div className="app-body">
        <NavRail />
        <main className="app-main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
