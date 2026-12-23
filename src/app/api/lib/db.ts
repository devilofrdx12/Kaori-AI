/**
 * Database compatibility barrel.
 *
 * All runtime queries use the lightweight Turso singleton in `./db/client` with
 * zero filesystem reads or DDL on the request path. Domain logic lives in
 * focused repositories under `./db/repositories/`.
 *
 * Schema migrations must be executed explicitly via `npm run db:migrate`.
 */

export { getDb, mapRows, type QueryResultLike } from "./db/client";

export {
  createUser,
  deleteUserAccount,
  findSessionUserWithToken,
  findUserByEmail,
  findUserById,
  invalidateUserCredentialsAndSessions,
  markUserEmailVerified,
  updateUserPassword,
  updateUserProStatus,
  type DBSessionUserWithToken,
  type DBUser,
} from "./db/repositories/users.repository";

export { recordUsageEvent } from "./db/repositories/usage.repository";

export {
  createConversation,
  deleteConversation,
  deleteUserConversations,
  findConversation,
  getConversationDetailBatch,
  getUserConversations,
  toggleConversationStar,
  touchConversation,
  updateConversationTitle,
  type ConversationDetailBatch,
  type DBConversation,
  type DBConversationAttachmentDetail,
  type DBConversationDetail,
  type DBConversationListItem,
  type DBConversationMessageDetail,
} from "./db/repositories/chats.repository";

export {
  deleteMessagesFrom,
  getConversationAttachments,
  getConversationMessages,
  insertMessage,
  insertMessageAttachment,
  type DBMessage,
  type DBMessageAttachment,
} from "./db/repositories/messages.repository";

export {
  createProject,
  deleteProject,
  findProject,
  getProjectConversationCount,
  getUserProjects,
  updateProject,
  type DBProject,
} from "./db/repositories/projects.repository";

export {
  deleteUserMemory,
  type DBUserMemory,
} from "./db/repositories/memories.repository";

export {
  DEFAULT_REFRESH_TTL_SEC,
  REFRESH_GRACE_WINDOW_SEC,
  consumePasswordResetToken,
  consumeRefreshToken,
  deletePasswordResetToken,
  deleteRefreshToken,
  deleteUserPasswordResetTokens,
  deleteUserRefreshTokens,
  findPasswordResetTokenByHash,
  findRefreshTokenByHash,
  findRefreshTokenById,
  findRefreshTokenRotationByHash,
  insertPasswordResetToken,
  insertRefreshToken,
  isMissingTableError,
  recordRefreshTokenRotation,
  rotateRefreshTokenAtomic,
  type DBPasswordResetToken,
  type DBRefreshToken,
  type DBRefreshTokenRotation,
} from "./db/repositories/auth-tokens.repository";

export {
  deleteOAuthToken,
  getOAuthToken,
  upsertOAuthToken,
  type DBOAuthToken,
} from "./db/repositories/oauth.repository";

export {
  createDocument,
  getDocument,
  type DBDocument,
} from "./db/repositories/documents.repository";
