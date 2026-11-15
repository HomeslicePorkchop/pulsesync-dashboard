import { useEffect } from 'react'
import { useNavigate, type NavigateFunction } from 'react-router'

/** Hands the router's navigate to a test, for moves the app has no link for. */
export function CaptureNavigate({
  navigateRef,
}: {
  navigateRef: { current: NavigateFunction | null }
}) {
  const navigate = useNavigate()
  useEffect(() => {
    navigateRef.current = navigate
  }, [navigateRef, navigate])
  return null
}
