import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { InvitePage, RescuePage } from '../features/login';
import { AuthGate } from './auth-gate';

export function AppRoutes() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/invite/*" element={<InvitePage />} />
        <Route path="/rescue/*" element={<RescuePage />} />
        <Route path="*" element={<AuthGate />} />
      </Routes>
    </BrowserRouter>
  );
}
