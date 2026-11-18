import { Route, Routes } from 'react-router';
import { Layout } from './components/Layout';
import AdminPage from './pages/AdminPage';
import { AdminOnly, ProtectedRoute, PublicOnly } from './components/Guards';
import { LoginPage, SignupPage } from './pages/Auth';
import AgentPage from './pages/AgentPage';
import BuilderEditPage from './pages/BuilderEditPage';
import BuilderPage from './pages/BuilderPage';
import Dashboard from './pages/Dashboard';
import Landing from './pages/Landing';
import Marketplace from './pages/Marketplace';
import { NotFoundPage, OfflinePage } from './pages/Misc';
import CreatorPage from './pages/CreatorPage';
import ProfilePage from './pages/ProfilePage';
import InvitePage from './pages/InvitePage';
import TeamPage from './pages/TeamPage';
import TeamsPage from './pages/TeamsPage';
import RunPage from './pages/RunPage';
import RunsPage from './pages/RunsPage';

export default function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Landing />} />
        <Route path="agents" element={<Marketplace />} />
        <Route path="agents/:slug" element={<AgentPage />} />
        <Route path="creators/:handle" element={<CreatorPage />} />
        <Route element={<PublicOnly />}>
          <Route path="signup" element={<SignupPage />} />
          <Route path="login" element={<LoginPage />} />
        </Route>
        <Route element={<ProtectedRoute />}>
          <Route path="app" element={<Dashboard />} />
          <Route path="builder" element={<BuilderPage />} />
          <Route path="builder/:id" element={<BuilderEditPage />} />
          <Route path="profile" element={<ProfilePage />} />
          <Route element={<AdminOnly />}>
            <Route path="admin" element={<AdminPage />} />
          </Route>
          <Route path="teams" element={<TeamsPage />} />
          <Route path="teams/:workspaceId" element={<TeamPage />} />
          <Route path="runs" element={<RunsPage />} />
          <Route path="runs/:id" element={<RunPage />} />
        </Route>
        <Route path="invite/:token" element={<InvitePage />} />
        <Route path="offline" element={<OfflinePage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
