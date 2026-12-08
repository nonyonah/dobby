"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { useApi } from "@/hooks/use-api";

/** Kept for callers that still name the plan; Dobby has no lapsed state now. */
export type Plan = "ACTIVE";

export type MeProfile = {
  currency?: string;
  country?: string | null;
  taxJurisdiction?: string | null;
  theme?: string | null;
  accentColor?: string | null;
};

export type MeData = {
  onboardedAt?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  profile?: MeProfile | null;
};

/**
 * How hard to try before deciding the server is unreachable.
 *
 * Two attempts, a beat apart. Enough to ride out the cold-start case on a
 * brand-new account, short enough that a genuinely down API still lands the user
 * somewhere they can see the problem rather than spinning.
 */
const ME_READ_ATTEMPTS = 2;
const ME_READ_RETRY_MS = 400;

type PlanContextValue = {
  /** Always ACTIVE: pricing and trials were removed. */
  plan: Plan;
  /** Always true: every feature is available to every account. */
  isPro: boolean;
  expired: boolean;
  trialStarted: boolean;
  trialDaysLeft: number | null;
  trialEndsAt: string | null;
  loading: boolean;
  /** The signed-in user's record from `/v1/me` (profile + onboarding). */
  me: MeData | null;
  /** Re-reads `/v1/me`, e.g. after Settings saves a profile change. */
  refresh: () => void;
  /**
   * `/v1/me` was asked and never answered, as opposed to answering with no user.
   * Onboarding uses this to tell an outage from a brand-new account.
   */
  meFailed: boolean;
};

const PlanContext = createContext<PlanContextValue>({
  plan: "ACTIVE",
  isPro: true,
  expired: false,
  trialStarted: false,
  trialDaysLeft: null,
  trialEndsAt: null,
  loading: true,
  me: null,
  refresh: () => {},
  meFailed: false,
});

/**
 * Reads the signed-in user's `/v1/me` once per session (and whenever
 * `refresh` is called). Access is not derived from it: Dobby is free, so the
 * provider reports full access unconditionally and only the profile and
 * onboarding state come from the server.
 */
export function PlanProvider({ children }: { children: React.ReactNode }) {
  const api = useApi();
  const { isLoaded, isSignedIn } = useAuth();
  const [me, setMe] = useState<MeData | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [meFailed, setMeFailed] = useState(false);
  const [version, setVersion] = useState(0);

  const refresh = useCallback(() => {
    setLoaded(false);
    setVersion((current) => current + 1);
  }, []);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;

    let cancelled = false;

    const read = (attempt: number) => {
      void api
        .get<{ data: MeData }>("/v1/me")
        .then((response) => {
          if (cancelled) return;
          setMe(response.data);
          setMeFailed(false);
        })
        .catch(() => {
          if (cancelled) return;
          // Retried rather than given up on. The first read for a brand-new
          // account is the heaviest one the API ever serves — it creates the
          // user, seeds the category list and reconciles legacy names — so it is
          // the one most likely to fail transiently.
          if (attempt < ME_READ_ATTEMPTS) {
            window.setTimeout(() => read(attempt + 1), ME_READ_RETRY_MS * attempt);
            return;
          }
          setMe(null);
          setMeFailed(true);
        })
        .finally(() => {
          if (!cancelled) setLoaded(true);
        });
    };

    read(1);
    return () => {
      cancelled = true;
    };
  }, [api, isLoaded, isSignedIn, version]);

  // Signed-out users are never "loading": they simply have no access.
  const loading = !isLoaded ? true : isSignedIn ? !loaded : false;

  const value = useMemo(
    () => ({
      plan: "ACTIVE" as Plan,
      isPro: true,
      expired: false,
      trialStarted: false,
      trialDaysLeft: null,
      trialEndsAt: null,
      loading,
      me,
      refresh,
      meFailed,
    }),
    [loading, me, refresh, meFailed],
  );

  return <PlanContext.Provider value={value}>{children}</PlanContext.Provider>;
}

export function usePlan() {
  return useContext(PlanContext);
}
