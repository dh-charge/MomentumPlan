import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { randomUUID } from "crypto";
import { getPrisma } from "@/lib/db";
import { ensurePersonalWorkspace } from "@/lib/workspace";
import { authConfig, buildProviders } from "@/lib/auth.config";
import { ensureAccessCode, normalizeAccessCode } from "@/lib/access-code";
import { runtimeEnv } from "@/lib/runtime-env";
import {
  clientFingerprint,
  isCodeLoginLimited,
  recordCodeLoginFailure,
} from "@/lib/code-attempts";

class CodeRateLimited extends CredentialsSignin {
  code = "rate_limited";
}

const localLoginEnabled = () => runtimeEnv("AUTH_ALLOW_LOCAL_LOGIN") === "true";

export const { handlers, auth, signIn, signOut } = NextAuth(async () => {
  const db = await getPrisma();

  return {
    ...authConfig,
    adapter: PrismaAdapter(db),
    session: { strategy: "jwt" as const },
    secret: runtimeEnv("AUTH_SECRET"),
    trustHost: true,
    providers: [
      ...buildProviders(),
      ...(localLoginEnabled()
        ? [
            Credentials({
              id: "local",
              name: "New local account",
              credentials: {},
              async authorize() {
                try {
                  const client = await getPrisma();
                  const id = `local-${randomUUID()}`;
                  const email = `${id}@momentum.local`;
                  const user = await client.user.create({
                    data: {
                      id,
                      name: "Local User",
                      email,
                    },
                  });
                  await ensurePersonalWorkspace(user.id, user.name ?? "Local User", client);
                  await ensureAccessCode(user.id, client);
                  return {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                  };
                } catch (err) {
                  console.error("[auth] local authorize failed", err);
                  throw err;
                }
              },
            }),
          ]
        : []),
      Credentials({
        id: "device-code",
        name: "Device code",
        credentials: {
          code: { label: "Code", type: "text" },
        },
        async authorize(credentials, request) {
          const client = await getPrisma();
          const code = normalizeAccessCode(String(credentials?.code ?? ""));
          if (code.length !== 6) return null;
          const fingerprint = clientFingerprint(request);
          if (await isCodeLoginLimited(client, fingerprint)) {
            throw new CodeRateLimited();
          }
          const user = await client.user.findUnique({ where: { accessCode: code } });
          if (!user) {
            await recordCodeLoginFailure(client, fingerprint);
            return null;
          }
          return {
            id: user.id,
            name: user.name,
            email: user.email,
          };
        },
      }),
    ],
    events: {
      async createUser({ user }) {
        if (user.id && user.email) {
          const client = await getPrisma();
          await ensurePersonalWorkspace(user.id, user.name ?? user.email, client);
          await ensureAccessCode(user.id, client).catch(console.error);
        }
      },
      async linkAccount({ user, account }) {
        if (
          account.provider === "microsoft-entra-id" &&
          user.id &&
          (account.access_token || account.refresh_token)
        ) {
          const client = await getPrisma();
          await client.calendarConnection.upsert({
            where: { userId: user.id },
            create: {
              userId: user.id,
              accessToken: account.access_token ?? null,
              refreshToken: account.refresh_token ?? null,
              expiresAt: account.expires_at
                ? new Date(account.expires_at * 1000)
                : null,
            },
            update: {
              accessToken: account.access_token ?? null,
              refreshToken: account.refresh_token ?? null,
              expiresAt: account.expires_at
                ? new Date(account.expires_at * 1000)
                : null,
            },
          });
          await client.schedulePrefs.upsert({
            where: { userId: user.id },
            create: { userId: user.id },
            update: {},
          });
        }
      },
      async signIn({ user, account }) {
        const client = await getPrisma();
        if (user.id && account?.provider === "local") {
          await ensurePersonalWorkspace(user.id, user.name ?? user.email ?? "Local User", client);
          await ensureAccessCode(user.id, client).catch(console.error);
        }

        if (user.id && (account?.provider === "device-code" || account?.provider === "google")) {
          await ensurePersonalWorkspace(user.id, user.name ?? user.email ?? "User", client);
          await ensureAccessCode(user.id, client).catch(console.error);
        }

        if (user.id && account?.provider === "microsoft-entra-id") {
          await ensurePersonalWorkspace(user.id, user.name ?? user.email ?? "User", client);
          await ensureAccessCode(user.id, client).catch(console.error);
          if (account.access_token || account.refresh_token) {
            await client.calendarConnection.upsert({
              where: { userId: user.id },
              create: {
                userId: user.id,
                accessToken: account.access_token ?? null,
                refreshToken: account.refresh_token ?? null,
                expiresAt: account.expires_at
                  ? new Date(account.expires_at * 1000)
                  : null,
              },
              update: {
                accessToken: account.access_token ?? null,
                refreshToken: account.refresh_token ?? null,
                expiresAt: account.expires_at
                  ? new Date(account.expires_at * 1000)
                  : null,
              },
            });
          }
        }
      },
    },
  };
});
