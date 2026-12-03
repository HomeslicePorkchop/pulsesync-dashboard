import { Route, Routes } from 'react-router'
import { RequireAuth } from './auth/RequireAuth'
import { AppLayout } from './layout/AppLayout'
import { LiveSessionProvider } from './live/LiveSessionProvider'
import { LoginPage } from './pages/LoginPage'
import { NotFoundPage } from './pages/NotFoundPage'
import { PatientDetailPage } from './pages/PatientDetailPage'
import { SettingsPage } from './pages/SettingsPage'
import { UnassignedPage } from './pages/UnassignedPage'
import { WardOverviewPage } from './pages/WardOverviewPage'
import { WardPage } from './pages/WardPage'

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        element={
          <RequireAuth>
            <LiveSessionProvider>
              <AppLayout />
            </LiveSessionProvider>
          </RequireAuth>
        }
      >
        <Route index element={<WardOverviewPage />} />
        <Route path="patients/:id" element={<PatientDetailPage />} />
        <Route path="wards/:ward" element={<WardPage />} />
        <Route path="unassigned" element={<UnassignedPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
