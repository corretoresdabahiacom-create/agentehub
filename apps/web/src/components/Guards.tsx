import { Navigate, Outlet, useLocation } from 'react-router';
import { safeNext } from '../lib/next';
import { useMe } from '../lib/queries';

export function ProtectedRoute() {
  const me = useMe();
  if (me.isPending) return <p aria-busy="true">…</p>;
  if (!me.data) return <Navigate to="/login" replace />;
  return <Outlet />;
}

/** Só admin da plataforma. O servidor valida de novo em cada rota; isto só evita mostrar tela vazia. */
export function AdminOnly() {
  const me = useMe();
  if (me.isPending) return <p aria-busy="true">…</p>;
  if (me.data?.user.platformRole !== 'admin') return <Navigate to="/app" replace />;
  return <Outlet />;
}

export function PublicOnly() {
  const me = useMe();
  const { search } = useLocation();
  if (me.isPending) return <p aria-busy="true">…</p>;
  if (me.data) return <Navigate to={safeNext(search) ?? '/app'} replace />;
  return <Outlet />;
}
