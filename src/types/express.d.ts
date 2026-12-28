import 'express-session';
import 'express-serve-static-core';
import { AccessLevel } from '../db';
import type { UploadedFile } from '../web/uploadedFile';
import type { ApiPermission } from '../shared/apiPermissions';
import type { AppLoginRequest } from '../web/companionLoginRequest';

/** A guild the logged-in user may act in, shown in the guild switcher. */
export interface SessionGuildSummary {
  guildId: string;
  name: string;
}

export interface SessionUser {
  discordId: string;
  discordName: string;
  discordAvatar: string | null;
  /** True for bot owners (user.is_owner): full access to every guild. */
  isOwner: boolean;
  /**
   * Effective access level for `currentGuildId` (owners always resolve to Admin).
   * Recomputed on login and on every guild switch — never trust it across guilds.
   */
  accessLevel: (typeof AccessLevel)[keyof typeof AccessLevel];
  /** The guild the session is currently acting in, or null until one is picked. */
  currentGuildId: string | null;
  /** Guilds this user may switch between (their memberships, or all guilds if owner). */
  guilds: SessionGuildSummary[];
}

/** What `/companion/login` was asked, held until the user answers. */
export interface PendingAppLogin extends AppLoginRequest {
  redirectUri: string;
  appState: string;
  expiresAt: number;
  codeChallenge: string;
}

declare module 'express-session' {
  interface SessionData {
    user?: SessionUser;
    /** When (ms epoch) the user logged in: the session ends 7 days after it (see `sessionLifetime.ts`). */
    loginAt?: number;
    /** When (ms epoch) a page load last renewed the session: it ends 24 hours after it. */
    lastSeenAt?: number;
    /** Pending Discord OAuth login; `returnTo` is a fixed, allowlisted path to land on afterwards. */
    oauthState?: { value: string; expiresAt: number; returnTo?: string };
    /**
     * When (ms epoch) this session last completed a Discord OAuth login. Passkey sign-in doesn't
     * set it, so adding a passkey can require a recent Discord login (step-up re-authentication).
     */
    discordAuthAt?: number;
    /**
     * The user's `user.session_generation` when this session was signed in (or re-issued after
     * "Sign out other sessions"). A session whose value is older than the row's is ended; a session
     * from before #1058 has none and counts as generation 0.
     */
    sessionGeneration?: number;
    csrfToken?: string;
    eventsubOAuthState?: { value: string; expiresAt: number };
    eventsubStreamerId?: number;
    /**
     * Pending owner-only Twitch chat bot account connect flow (see #550), set by
     * /admin/bot-auth/connect. `attemptStartedAt` is this attempt's identifier from
     * `mintBotConnectAttemptId()` — ordered by when the owner started it (not when its callback
     * later completes), with a built-in tiebreaker so two attempts started in the same millisecond
     * can't collide — passed through to `saveBotChatTokenIfLatestAttempt()` so two
     * independently-completing connect attempts are ordered correctly against each other.
     */
    botOAuthState?: { value: string; expiresAt: number; attemptStartedAt: number };
    /** Pending app loopback OAuth login, set by /companion/login. */
    companionOAuth?: PendingAppLogin;
    /** An app login waiting on the consent page: set once Discord has proved who is logging in. */
    companionConsent?: PendingAppLogin & {
      discordId: string; displayName: string; requestId: string;
      /** `user.session_generation` when Discord signed the user in; "sign out other sessions" moves it on. */
      sessionGeneration: number;
    };
    /** Pending WebAuthn (passkey) challenge, set by the /auth/passkey options routes and consumed by verify. */
    webauthnChallenge?: {
      purpose: 'register' | 'login';
      value: string;
      discordId?: string;
      /** base64url user handle put in the registration options, stored with the new passkey. */
      userHandle?: string;
      expiresAt: number;
    };
  }
}

declare module 'express-serve-static-core' {
  interface Request {
    csrfToken(): string;
    /** The API key this request authenticated with, set by `authenticateApiKey`. Not bound to a
     *  guild: each route resolves its own target guild. `hash` lets a long-lived handler re-check
     *  this exact secret later, not just whether its owner has some active key. */
    apiKey?: { id: number; discordId: string; permissions: ApiPermission[]; hash: string };
    /** The finished chunked upload, set by the chunked-upload complete route (see `chunkedUploadRoutes.ts`). */
    file?: UploadedFile;
  }
}

export {};
