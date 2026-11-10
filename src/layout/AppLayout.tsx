import { NavLink, Outlet } from 'react-router'
import { useAuth, useStaff } from '../auth/AuthContext'

export function AppLayout() {
  const { signOut } = useAuth()
  const staff = useStaff()

  return (
    <div className="app">
      <header className="app-header">
        <span className="brand">PulseSync</span>
        <nav aria-label="Main">
          <NavLink to="/" end>
            Ward overview
          </NavLink>
          <NavLink to="/settings">Settings</NavLink>
        </nav>
        <div className="account">
          <span>
            {staff.email || staff.uid} <span className="role">{staff.role}</span>
          </span>
          <button type="button" className="secondary" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  )
}
