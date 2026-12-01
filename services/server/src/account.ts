// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createSessionTokenSource, createUserClient } from "@xcenter-id/client";
import { createXCenterOIDC, type LoginTransaction } from "@xcenter-id/server";

const sessionCookie = "fieldplay_account";
const loginCookie = "fieldplay_login";
const randomId = () => randomBytes(32).toString("base64url");

function cookie(req: IncomingMessage, key: string) {
  return req.headers.cookie
    ?.split(/;\s*/)
    .find((part) => part.startsWith(key + "="))
    ?.slice(key.length + 1);
}

function setCookie(
  res: ServerResponse,
  key: string,
  value: string,
  seconds: number,
) {
  res.appendHeader(
    "Set-Cookie",
    `${key}=${value}; Path=/api/account; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`,
  );
}

export function createAccountHandler(config: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}) {
  const callback = new URL(config.redirectUri);
  if (
    callback.protocol !== "https:" ||
    callback.pathname !== "/api/account/callback" ||
    callback.search ||
    callback.hash
  )
    throw new Error(
      "Fieldplay requires an exact HTTPS /api/account/callback URL",
    );

  let oidc: ReturnType<typeof createXCenterOIDC> | undefined;
  const provider = () =>
    (oidc ??= createXCenterOIDC({
      ...config,
      file: false,
      scopes: ["openid", "profile", "friends", "app_data", "offline_access"],
    }).catch((error) => {
      oidc = undefined;
      throw error;
    }));

  const logins = new Map<string, LoginTransaction>();
  const sessions = new Map<
    string,
    {
      subject: string;
      getAccessToken: () => Promise<string>;
      expiresAt: number;
    }
  >();

  return async (req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.startsWith("/api/account/")) return false;
    const url = new URL(callback.origin + req.url);
    if (!url.pathname.startsWith("/api/account/")) return false;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const json = (status: number, body: object) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const redirect = (location: string) => {
      res.writeHead(303, { Location: location });
      res.end();
    };
    const now = Date.now();
    for (const [id, entry] of logins)
      if (entry.expiresAt <= now) logins.delete(id);
    for (const [id, entry] of sessions)
      if (entry.expiresAt <= now) sessions.delete(id);
    const sessionId = cookie(req, sessionCookie) ?? "";
    const session = sessions.get(sessionId);

    try {
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/account/login": {
          if (logins.size >= 256) {
            json(503, { error: "Sign-in is busy" });
            break;
          }
          const { url: authorization, transaction } = await (
            await provider()
          ).begin();
          if (logins.size >= 256) {
            json(503, { error: "Sign-in is busy" });
            break;
          }
          logins.delete(cookie(req, loginCookie) ?? "");
          const id = randomId();
          logins.set(id, transaction);
          setCookie(res, loginCookie, id, 300);
          redirect(authorization.href);
          break;
        }
        case "GET /api/account/callback": {
          const id = cookie(req, loginCookie) ?? "";
          const transaction = logins.get(id);
          logins.delete(id);
          setCookie(res, loginCookie, "", 0);
          if (!transaction || sessions.size >= 2048) {
            json(400, { error: "Start sign-in again" });
            break;
          }
          const { tokens, identity } = await (
            await provider()
          ).complete(url, transaction);
          if (sessions.size >= 2048) {
            json(503, { error: "Sign-in is busy" });
            break;
          }
          if (!identity.sub) {
            json(400, { error: "X-Center ID did not return an account" });
            break;
          }
          const accessSeconds = Math.min(tokens.expires_in ?? 300, 3600);
          const seconds = tokens.refresh_token ? 14 * 86_400 : accessSeconds;
          const newId = randomId();
          sessions.delete(sessionId);
          let current = {
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            expiresAt: Date.now() + accessSeconds * 1000,
          };
          let pending: Promise<unknown> = Promise.resolve();
          const getAccessToken = createSessionTokenSource({
            withLock(work) {
              const next = pending.then(work);
              pending = next.catch(() => undefined);
              return next;
            },
            load: async () => (sessions.has(newId) ? current : null),
            save: async (updated) => {
              current = updated;
            },
            refresh: async (token) => {
              try {
                return await (await provider()).refresh(token);
              } catch (error) {
                sessions.delete(newId);
                throw error;
              }
            },
          });
          sessions.set(newId, {
            subject: identity.sub,
            getAccessToken,
            expiresAt: Date.now() + seconds * 1000,
          });
          setCookie(res, sessionCookie, newId, seconds);
          redirect("/?account=1#app");
          break;
        }
        case "GET /api/account/session": {
          if (!session) {
            json(200, { profile: null });
            break;
          }
          const { name, preferred_username, picture } = await (
            await provider()
          ).userInfo(await session.getAccessToken(), session.subject);
          json(200, {
            profile: { name, preferred_username, hasPhoto: Boolean(picture) },
          });
          break;
        }
        case "GET /api/account/avatar": {
          if (!session) {
            json(401, { error: "Sign in to see your profile photo" });
            break;
          }
          const user = createUserClient({
            clientId: config.clientId,
            getAccessToken: session.getAccessToken,
          });
          const photo = await user.avatar({
            signal: AbortSignal.timeout(5000),
          });
          const contentType = photo.headers.get("content-type");
          if (contentType !== "image/jpeg") {
            await photo.body?.cancel();
            json(502, { error: "Profile photo unavailable" });
            break;
          }
          const bytes = Buffer.from(await photo.arrayBuffer());
          res.writeHead(200, {
            "Content-Type": contentType,
            "X-Content-Type-Options": "nosniff",
          });
          res.end(bytes);
          break;
        }
        case "GET /api/account/friends": {
          if (!session) {
            json(401, { error: "Sign in to see friends" });
            break;
          }
          const user = createUserClient({
            clientId: config.clientId,
            getAccessToken: session.getAccessToken,
          });
          const { friends } = await user.friends();
          json(200, { friends: friends.map(({ username }) => ({ username })) });
          break;
        }
        case "POST /api/account/logout":
          if (req.headers.origin !== callback.origin) {
            json(403, { error: "Invalid origin" });
            break;
          }
          sessions.delete(sessionId);
          setCookie(res, sessionCookie, "", 0);
          json(200, { profile: null });
          break;
        default:
          json(404, { error: "Account route not found" });
      }
    } catch (error) {
      if (
        url.pathname === "/api/account/session" &&
        session &&
        !sessions.has(sessionId)
      ) {
        setCookie(res, sessionCookie, "", 0);
        json(200, { profile: null });
        return true;
      }
      if (
        url.pathname === "/api/account/friends" &&
        typeof error === "object" &&
        error &&
        "status" in error &&
        (error.status === 401 || error.status === 403)
      ) {
        json(error.status, {
          error:
            "Friends access is unavailable. Check your X-Center ID permissions.",
        });
        return true;
      }
      json(url.pathname === "/api/account/callback" ? 400 : 502, {
        error:
          url.pathname === "/api/account/avatar"
            ? "Profile photo unavailable"
            : "X-Center ID sign-in could not be completed",
      });
    }
    return true;
  };
}
