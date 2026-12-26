import { API_URL } from '../config';
import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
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

function readStoredUser() {
  try {
    const saved = localStorage.getItem('collab_user');
    return saved ? JSON.parse(saved) : GUEST_USER;
  } catch {
    localStorage.removeItem('collab_user');
    return GUEST_USER;
  }
}

export function AuthProvider({ children }) {
  const [token, setToken] = useState(() => localStorage.getItem('collab_token') || null);
  const [currentUser, setCurrentUser] = useState(() => (
    localStorage.getItem('collab_token') ? readStoredUser() : GUEST_USER
  ));
  const [isMember, setIsMember] = useState(() => (
    localStorage.getItem('collab_token') ? Boolean(readStoredUser()?.isMember) : false
  ));
  const [isAuthChecking, setIsAuthChecking] = useState(() => Boolean(localStorage.getItem('collab_token')));
  const [authError, setAuthError] = useState(null);

  const clearSession = useCallback(() => {
    setCurrentUser(GUEST_USER);
    setToken(null);
    setIsMember(false);
    localStorage.removeItem('collab_user');
    localStorage.removeItem('collab_token');
  }, []);

  const logout = useCallback(async () => {
    const activeToken = token;
    clearSession();
    setAuthError(null);
    if (activeToken) {
      try {
        await fetch(`${API_URL}/api/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${activeToken}` }
        });
      } catch {
        // Best-effort server revocation
      }
    }
  }, [token, clearSession]);

  // Verify token on mount or token change
  useEffect(() => {
    if (!token) {
      setIsAuthChecking(false);
      setIsMember(false);
      return;
    }

    let cancelled = false;
    setIsAuthChecking(true);
    setAuthError(null);

    fetch(`${API_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(res.status === 401 || res.status === 403 ? 'Session expired' : 'Failed to verify session');
        }
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        if (data.user) {
          const memberFlag = Boolean(data.user.isMember);
          const normalizedUser = { ...data.user, isMember: memberFlag };
          setCurrentUser(normalizedUser);
          setIsMember(memberFlag);
          localStorage.setItem('collab_user', JSON.stringify(normalizedUser));
        } else {
          clearSession();
        }
      })
      .catch((err) => {
        if (cancelled) return;
        clearSession();
        setAuthError(err.message || 'Unable to verify session');
      })
      .finally(() => {
        if (!cancelled) setIsAuthChecking(false);
      });

    return () => {
      cancelled = true;
    };
  }, [token, clearSession]);

  const loginSuccess = useCallback((user, jwtToken) => {
    const memberFlag = Boolean(user?.isMember);
    const normalizedUser = { ...user, isMember: memberFlag };
    setCurrentUser(normalizedUser);
    setToken(jwtToken);
    setIsMember(memberFlag);
    setAuthError(null);
    setIsAuthChecking(false);
    localStorage.setItem('collab_user', JSON.stringify(normalizedUser));
    localStorage.setItem('collab_token', jwtToken);
  }, []);

  const markMemberStatus = useCallback((memberFlag) => {
    setIsMember(Boolean(memberFlag));
    setCurrentUser((prev) => {
      const updated = { ...prev, isMember: Boolean(memberFlag) };
      localStorage.setItem('collab_user', JSON.stringify(updated));
      return updated;
    });
  }, []);

  const updateCurrentUserRole = useCallback((newRole) => {
    setCurrentUser((prev) => {
      if (!prev || prev.role === newRole) return prev;
      const updated = { ...prev, role: newRole };
      localStorage.setItem('collab_user', JSON.stringify(updated));
      return updated;
    });
  }, []);

  const can = useCallback((permission) => {
    if (!token || !isMember) return false;
    return hasPermission(currentUser.role, permission);
  }, [token, isMember, currentUser.role]);

  const authFetch = useCallback((url, options = {}) => {
    const headers = {
      'Content-Type': 'application/json',
      ...options.headers
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return fetch(url, { ...options, headers });
  }, [token]);

  return (
    <AuthContext.Provider value={{
      currentUser,
      token,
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
