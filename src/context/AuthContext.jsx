import { API_URL } from '../config';
import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { ROLES, hasPermission, ROLE_BADGES } from '../utils/rbacPermissions';

const AuthContext = createContext();

const GUEST_USER = {
  id: 'usr_guest',
  name: 'Guest Developer',
  email: 'guest@collabide.dev',
  role: ROLES.VIEWER,
  isMember: false,
  avatarColor: '#9CA3AF',
  initials: 'GD'
};

export function AuthProvider({ children }) {
  const [currentUser, setCurrentUser] = useState(GUEST_USER);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isMember, setIsMember] = useState(false);
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  const [authError, setAuthError] = useState(null);
  const refreshPromiseRef = useRef(null);

  const clearSession = useCallback(() => {
    setCurrentUser(GUEST_USER);
    setIsAuthenticated(false);
    setIsMember(false);
    // Remove any legacy tokens left from older builds
    try {
      localStorage.removeItem('collab_user');
      localStorage.removeItem('collab_token');
    } catch {
      // ignore storage errors
    }
  }, []);

  const applyAuthenticatedUser = useCallback((user) => {
    if (!user) {
      clearSession();
      return false;
    }
    const memberFlag = Boolean(user.isMember);
    setCurrentUser({ ...user, isMember: memberFlag });
    setIsAuthenticated(true);
    setIsMember(memberFlag);
    setAuthError(null);
    return true;
  }, [clearSession]);

  const tryRefreshSession = useCallback(async () => {
    if (refreshPromiseRef.current) return refreshPromiseRef.current;

    const promise = (async () => {
      try {
        const res = await fetch(`${API_URL}/api/auth/refresh`, {
          method: 'POST',
          credentials: 'include'
        });
        if (!res.ok) return false;
        const data = await res.json().catch(() => ({}));
        if (data.user) {
          return applyAuthenticatedUser(data.user);
        }
        return false;
      } catch {
        return false;
      } finally {
        refreshPromiseRef.current = null;
      }
    })();

    refreshPromiseRef.current = promise;
    return promise;
  }, [applyAuthenticatedUser]);

  const logout = useCallback(async () => {
    clearSession();
    setAuthError(null);
    try {
      await fetch(`${API_URL}/api/auth/logout`, {
        method: 'POST',
        credentials: 'include'
      });
    } catch {
      // Best-effort server revocation
    }
  }, [clearSession]);

  // Verify HttpOnly cookie session on mount (with automatic refresh fallback)
  useEffect(() => {
    let cancelled = false;
    // Purge legacy localStorage JWTs if present
    try {
      localStorage.removeItem('collab_token');
      localStorage.removeItem('collab_user');
    } catch {
      // ignore
    }

    (async () => {
      setIsAuthChecking(true);
      try {
        const res = await fetch(`${API_URL}/api/auth/me`, {
          credentials: 'include'
        });
        if (cancelled) return;
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          applyAuthenticatedUser(data.user);
          return;
        }
        if (res.status === 401) {
          const refreshed = await tryRefreshSession();
          if (cancelled) return;
          if (!refreshed) clearSession();
          return;
        }
        clearSession();
      } catch {
        if (!cancelled) {
          clearSession();
          setAuthError('Unable to reach authentication server');
        }
      } finally {
        if (!cancelled) setIsAuthChecking(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [applyAuthenticatedUser, tryRefreshSession, clearSession]);

  const loginSuccess = useCallback((user) => {
    applyAuthenticatedUser(user);
    setIsAuthChecking(false);
  }, [applyAuthenticatedUser]);

  const markMemberStatus = useCallback((memberFlag) => {
    setIsMember(Boolean(memberFlag));
    setCurrentUser((prev) => ({ ...prev, isMember: Boolean(memberFlag) }));
  }, []);

  const updateCurrentUserRole = useCallback((newRole) => {
    setCurrentUser((prev) => (prev && prev.role !== newRole ? { ...prev, role: newRole } : prev));
  }, []);

  const can = useCallback((permission) => {
    if (!isAuthenticated || !isMember) return false;
    return hasPermission(currentUser.role, permission);
  }, [isAuthenticated, isMember, currentUser.role]);

  const authFetch = useCallback(async (url, options = {}) => {
    const headers = {
      'Content-Type': 'application/json',
      ...options.headers
    };
    const res = await fetch(url, { ...options, headers, credentials: 'include' });
    if (res.status !== 401) return res;

    // Attempt one transparent refresh rotation on 401
    const refreshed = await tryRefreshSession();
    if (!refreshed) {
      clearSession();
      return res;
    }
    return fetch(url, { ...options, headers, credentials: 'include' });
  }, [tryRefreshSession, clearSession]);

  return (
    <AuthContext.Provider value={{
      currentUser,
      isAuthenticated,
      isMember,
      isAuthChecking,
      authError,
      loginSuccess,
      logout,
      clearSession,
      markMemberStatus,
      updateCurrentUserRole,
      can,
      authFetch,
      roleBadge: ROLE_BADGES[currentUser.role] || ROLE_BADGES.viewer
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
