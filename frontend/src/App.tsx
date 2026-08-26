import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { ProjectListPage } from './pages/ProjectListPage';
import { ProjectDetailPage } from './pages/ProjectDetailPage';
import { ReviewPage } from './pages/ReviewPage';
import { KnowledgeBasePage } from './pages/KnowledgeBasePage';
import './App.css';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 2000 } },
});

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <div style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 960, margin: '0 auto', padding: '1.5rem 1rem' }}>
          <header style={{ marginBottom: '1.5rem' }}>
            <Link to="/" style={{ textDecoration: 'none', color: 'inherit' }}>
              <h2 style={{ margin: 0 }}>Claude Project Pipeline</h2>
            </Link>
          </header>
          <Routes>
            <Route path="/" element={<ProjectListPage />} />
            <Route path="/projects/:id" element={<ProjectDetailPage />} />
            <Route path="/projects/:id/review" element={<ReviewPage />} />
            <Route path="/projects/:id/knowledge" element={<KnowledgeBasePage />} />
          </Routes>
        </div>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export default App;
