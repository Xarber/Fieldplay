// SPDX-License-Identifier: AGPL-3.0-only
import { AccountOverview } from "@authnjs/expo/account-overview";
import { useEffect, useState } from "react";
import { Button, Txt } from "../components/ui";

type Profile = { name: string; username: string; photo?: { uri: string } };

async function accountRequest(path: string, method = "GET") {
  const response = await fetch(`/api/account/${path}`, {
    method,
    cache: "no-store",
  });
  if (
    !response.ok ||
    !response.headers.get("content-type")?.includes("application/json")
  )
    throw new Error("Account service is unavailable.");
  return response.json();
}

export default function XCenterAccount() {
  const [profile, setProfile] = useState<Profile | null>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void accountRequest("session")
      .then(({ profile: current }) => {
        if (active)
          setProfile(
            current
              ? {
                  name:
                    current.name || current.preferred_username || "X-Center ID",
                  username: current.preferred_username ?? "",
                  photo: current.hasPhoto
                    ? { uri: "/api/account/avatar" }
                    : undefined,
                }
              : null,
          );
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  if (failed)
    return (
      <Button
        label="Retry X-Center ID"
        onPress={() => {
          setFailed(false);
          setAttempt((value) => value + 1);
        }}
      />
    );
  if (profile === undefined) return <Txt>Checking X-Center ID…</Txt>;

  return (
    <AccountOverview
      profile={profile}
      clientId="xid-e7b179cb-49fc-43da-9ee7-bc7153c0dfad"
      webSignIn={{ startPath: "/api/account/login" }}
      onSignOut={async () => {
        await accountRequest("logout", "POST");
        setProfile(null);
      }}
    />
  );
}
