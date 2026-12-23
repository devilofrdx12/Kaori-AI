import { getOne, run } from "../client";

export type DBOAuthToken = {
  id: string;
  user_id: string;
  provider: string;
  access_token_enc: string;
  refresh_token_enc?: string | null;
  expires_at?: number | null;
  scope?: string | null;
  created_at: number;
};

export async function upsertOAuthToken(token: Omit<DBOAuthToken, "created_at">) {
  await run(
    `INSERT INTO oauth_tokens (id, user_id, provider, access_token_enc, refresh_token_enc, expires_at, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, provider) DO UPDATE SET
       access_token_enc = excluded.access_token_enc,
       refresh_token_enc = COALESCE(excluded.refresh_token_enc, oauth_tokens.refresh_token_enc),
       expires_at = excluded.expires_at,
       scope = excluded.scope`,
    [
      token.id,
      token.user_id,
      token.provider,
      token.access_token_enc,
      token.refresh_token_enc || null,
      token.expires_at || null,
      token.scope || null,
    ]
  );
}

export async function getOAuthToken(
  userId: string,
  provider: string
): Promise<DBOAuthToken | undefined> {
  return getOne<DBOAuthToken>(
    "SELECT * FROM oauth_tokens WHERE user_id = ? AND provider = ?",
    [userId, provider]
  );
}

export async function deleteOAuthToken(userId: string, provider: string) {
  await run("DELETE FROM oauth_tokens WHERE user_id = ? AND provider = ?", [
    userId,
    provider,
  ]);
}
