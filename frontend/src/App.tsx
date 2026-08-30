import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { AppLayout } from './components/AppLayout';
import { ProjectListPage } from './pages/ProjectListPage';
import { ProjectDetailPage } from './pages/ProjectDetailPage';
import { ReviewPage } from './pages/ReviewPage';
import { KnowledgeBasePage } from './pages/KnowledgeBasePage';
import { IdeationPage } from './pages/IdeationPage';
import { SubmitFeaturePage } from './pages/SubmitFeaturePage';
import { HelpPage } from './pages/HelpPage';
import { UpdatePage } from './pages/UpdatePage';
import { SchedulePage } from './pages/SchedulePage';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 2000 } },
});

/** Unmatched routes previously rendered an empty page with no explanation. */
function NotFoundPage() {
  return (
    <div className="page-narrow">
      <div className="page-header">
        <div>
          <h1>No such page</h1>
          <p className="muted">That address doesn't match anything in AgenticFlow.</p>
        </div>
      </div>
      <Link to="/" className="btn btn-primary">
        Go to overview
      </Link>
    </div>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route element={<AppLayout />}>
            <Route path="/" element={<ProjectListPage />} />
            <Route path="/submit" element={<SubmitFeaturePage />} />
            <Route path="/help" element={<HelpPage />} />
            <Route path="/update" element={<UpdatePage />} />
            <Route path="/schedule" element={<SchedulePage />} />
            <Route path="/projects/:id" element={<ProjectDetailPage />} />
            <Route path="/projects/:id/review" element={<ReviewPage />} />
            <Route path="/projects/:id/ideation" element={<IdeationPage />} />
            <Route path="/projects/:id/knowledge" element={<KnowledgeBasePage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export default App;
