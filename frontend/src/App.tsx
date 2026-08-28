import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { ProjectListPage } from './pages/ProjectListPage';
import { ProjectDetailPage } from './pages/ProjectDetailPage';
import { ReviewPage } from './pages/ReviewPage';
import { KnowledgeBasePage } from './pages/KnowledgeBasePage';
import { IdeationPage } from './pages/IdeationPage';
import { SubmitFeaturePage } from './pages/SubmitFeaturePage';
import { HelpPage } from './pages/HelpPage';
import { UpdatePage } from './pages/UpdatePage';
import { UpdateBadge } from './components/UpdateBadge';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 2000 } },
});

function BrandMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 32 32" fill="none">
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

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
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
            <div className="row" style={{ gap: 'var(--space-3)' }}>
              {/* Renders nothing when there's nothing waiting, so the header
                  stays quiet on an up-to-date server. */}
              <UpdateBadge />
              <Link to="/help" className="btn btn-ghost btn-sm">
                Help
              </Link>
              {/* Always reachable: an idea shouldn't need three clicks into a project. */}
              <Link to="/submit" className="btn btn-primary btn-sm">
                + Feature
              </Link>
            </div>
          </header>
          <main className="app-main">
            <Routes>
              <Route path="/" element={<ProjectListPage />} />
              <Route path="/submit" element={<SubmitFeaturePage />} />
              <Route path="/help" element={<HelpPage />} />
              <Route path="/update" element={<UpdatePage />} />
              <Route path="/projects/:id" element={<ProjectDetailPage />} />
              <Route path="/projects/:id/review" element={<ReviewPage />} />
              <Route path="/projects/:id/ideation" element={<IdeationPage />} />
              <Route path="/projects/:id/knowledge" element={<KnowledgeBasePage />} />
            </Routes>
          </main>
        </div>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export default App;
