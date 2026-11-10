import { NavLink, Outlet } from 'react-router'
import { useStaff } from '../auth/AuthContext'
import { SignOutButton } from '../components/SignOutButton'

export function AppLayout() {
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
          <SignOutButton />
        </div>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  )
}
