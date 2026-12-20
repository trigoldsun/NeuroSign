import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api, setCsrfToken, setStepUpToken } from "../lib/api";
import type { Me } from "../lib/types";

interface AuthContextValue {
  me: Me | null;
  loading: boolean;
  setMe: (me: Me | null) => void;
  refresh: () => Promise<Me | null>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [me, setMeState] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const setMe = useCallback((next: Me | null) => {
    setMeState(next);
    setCsrfToken(next?.csrfToken || "");
    if (!next) setStepUpToken("");
  }, []);

  const refresh = useCallback(async (): Promise<Me | null> => {
    try {
      const data = await api<Me>("/me");
      setMe(data);
      return data;
    } catch {
      setMe(null);
      return null;
    }
  }, [setMe]);

  useEffect(() => {
    (async () => {
      await refresh();
      setLoading(false);
    })();
  }, [refresh]);

  const logout = useCallback(async () => {
    try {
      await api("/auth/logout", { method: "POST" });
    } catch {
      /* session might already be gone */
    }
    setMe(null);
  }, [setMe]);

  return <AuthContext.Provider value={{ me, loading, setMe, refresh, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
