"use client";

import { SessionContext, SessionProvider } from "next-auth/react";
import { isDevMode } from "@/core/utils/isDevMode";

const devSession = {
  user: {
    id: "dev-user-id",
    name: "Dev User",
    email: "dev@example.com",
    tier: "premium",
  },
  expires: "9999-12-31T23:59:59.999Z",
};

export default function AuthProvider({ children }: { children: React.ReactNode }) {
  if (isDevMode()) {
    // The auth endpoint has no dev session; NextAuth's refresh would erase it.
    return (
      <SessionContext.Provider value={{ data: devSession, status: "authenticated", update: async () => devSession }}>
        {children}
      </SessionContext.Provider>
    );
  }

  return <SessionProvider>{children}</SessionProvider>;
}
