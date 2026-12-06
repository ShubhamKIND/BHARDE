/**
 * BHARDE — Group Chat Data Service (Phase C5.2)
 *
 * Dedicated data-access layer for `public.group_messages`.
 * Completely independent of financial reducers, payments, settlements,
 * refunds, rides, and `groupService.ts`.
 *
 * Security & Integrity Guarantees:
 * - Never sends `sender_user_id`, `sender_member_id`, `sender_name_snapshot`,
 *   `id`, or `created_at` in INSERT payloads; PostgreSQL trigger
 *   `private.derive_group_message_sender()` derives them authoritatively.
 * - Uses keyset pagination `(created_at DESC, id DESC)` with a compound OR filter
 *   so tied timestamps never skip messages.
 * - Handles PostgreSQL `23505` duplicate-nonce conflicts via a scoped SELECT
 *   recovery (never `upsert` or `update`), relying on RLS and sender identity.
 * - Realtime subscriptions are intentionally deferred to Phase C5.3.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../types/database.types';
import { supabase } from './supabase';

export type DbGroupMessageRow =
  Database['public']['Tables']['group_messages']['Row'];

export const MAX_CHAT_MESSAGE_LENGTH = 2000;
export const DEFAULT_CHAT_PAGE_SIZE = 50;
export const MAX_CHAT_PAGE_SIZE = 100;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILTER_UNSAFE_CHARS = /[,()\r\n]/;

export interface ChatMessage {
  readonly id: string;
  readonly groupId: string;
  readonly senderUserId: string;
  readonly senderMemberId: string;
  readonly senderName: string;
  readonly body: string;
  readonly clientNonce: string | null;
  readonly createdAt: string;
}

export interface ChatMessageCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface FetchGroupMessagesInput {
  readonly groupId: string;
  readonly limit?: number;
  readonly before?: ChatMessageCursor | null;
}

export interface FetchGroupMessagesResult {
  /**
   * Messages ordered chronologically (oldest first, newest last) for UI
   * rendering. Underlying DB queries fetch newest-first `(created_at DESC, id DESC)`
   * and reverse the bounded page before returning.
   */
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly hasMore: boolean;
  /**
   * Cursor pointing to the oldest message in `messages`, usable as `before`
   * to fetch an earlier page when `hasMore` is true.
   */
  readonly nextCursor: ChatMessageCursor | null;
}

export interface SendGroupMessageInput {
  readonly groupId: string;
  readonly body: string;
  readonly clientNonce?: string | null;
}

export type ChatFailureKind =
  | 'validation'
  | 'authentication'
  | 'permission'
  | 'rate_limit'
  | 'network'
  | 'duplicate_recovery'
  | 'database'
  | 'unknown';

export type ChatOperation =
  | 'fetch_messages'
  | 'send_message'
  | 'nonce_recovery';

export class ChatServiceError extends Error {
  readonly kind: ChatFailureKind;
  readonly operation: ChatOperation;
  readonly supabaseCode: string;

  constructor(
    kind: ChatFailureKind,
    operation: ChatOperation,
    message: string,
    supabaseCode = '',
  ) {
    super(message);
    this.name = 'ChatServiceError';
    this.kind = kind;
    this.operation = operation;
    this.supabaseCode = supabaseCode;
  }
}

interface SupabaseErrorLike {
  readonly message?: string;
  readonly code?: string | null;
}

export function classifyChatFailure(error: SupabaseErrorLike): ChatFailureKind {
  const message = error.message ?? '';
  const code = (error.code ?? '').trim();

  if (
    code === 'P0429' ||
    code === '429' ||
    /rate.?limit|too many requests|rate_limit_exceeded/i.test(message)
  ) {
    return 'rate_limit';
  }

  if (
    /failed to fetch|networkerror|network request failed|load failed|timeout|timed out|uri too long|request-uri too large/i.test(
      message,
    )
  ) {
    return 'network';
  }

  if (
    code === 'PGRST301' ||
    code === 'PGRST302' ||
    /auth_required|jwt|not authenticated|invalid claim|invalid token|session expired/i.test(
      message,
    )
  ) {
    return 'authentication';
  }

  if (
    code === '42501' ||
    /row-level security|permission denied|not_active_group_member|\brls\b/i.test(
      message,
    )
  ) {
    return 'permission';
  }

  if (
    /^[0-9A-Z]{5}$/.test(code) ||
    code.startsWith('PGRST') ||
    /does not exist|syntax error|invalid input syntax|violates check constraint/i.test(
      message,
    )
  ) {
    return 'database';
  }

  return 'unknown';
}

function toUserReadableMessage(
  kind: ChatFailureKind,
  operation: ChatOperation,
  rawMessage: string,
): string {
  switch (kind) {
    case 'rate_limit':
      return 'You are sending messages too quickly. Please wait a moment before sending another message.';
    case 'authentication':
      return 'Your session has expired. Sign in again to use group chat.';
    case 'permission':
      return operation === 'send_message'
        ? 'Only active members of this group can send messages.'
        : 'You do not have access to messages in this group.';
    case 'network':
      return operation === 'send_message'
        ? 'Network error while sending message. You can safely retry.'
        : 'Network error while loading group messages. Please retry.';
    case 'duplicate_recovery':
      return 'We could not confirm whether your previous message was saved. Please refresh before retrying.';
    case 'database':
      return operation === 'send_message'
        ? `Could not send message: ${rawMessage || 'database constraint error.'}`
        : `Could not load messages: ${rawMessage || 'database error.'}`;
    case 'validation':
      return rawMessage;
    case 'unknown':
      return rawMessage || 'Unexpected group chat error. Please try again.';
  }
}

function mapSupabaseError(
  error: SupabaseErrorLike,
  operation: ChatOperation,
): ChatServiceError {
  const kind = classifyChatFailure(error);
  const code = (error.code ?? '').trim();
  const rawMessage = error.message ?? '';
  return new ChatServiceError(
    kind,
    operation,
    toUserReadableMessage(kind, operation, rawMessage),
    code,
  );
}

function mapThrownError(
  err: unknown,
  operation: ChatOperation,
): ChatServiceError {
  if (err instanceof ChatServiceError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  return mapSupabaseError({ message }, operation);
}

/**
 * Generates an RFC 4122 v4 UUID for client-side idempotent retries.
 */
export function generateChatClientNonce(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
    '',
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Maps a persisted `public.group_messages` database row into a `ChatMessage`.
 * Uses `sender_name_snapshot` directly so historical messages render even if
 * the sender later leaves the group.
 */
export function mapDbGroupMessageToChatMessage(
  row: DbGroupMessageRow,
): ChatMessage {
  return {
    id: row.id,
    groupId: row.group_id,
    senderUserId: row.sender_user_id,
    senderMemberId: row.sender_member_id,
    senderName: row.sender_name_snapshot,
    body: row.body,
    clientNonce: row.client_nonce,
    createdAt: row.created_at,
  };
}

function validateGroupId(groupId: string, operation: ChatOperation): string {
  const trimmed = typeof groupId === 'string' ? groupId.trim() : '';
  if (!trimmed) {
    throw new ChatServiceError('validation', operation, 'Group ID is required.');
  }
  return trimmed;
}

function validateLimit(rawLimit: number | undefined): number {
  if (rawLimit === undefined) {
    return DEFAULT_CHAT_PAGE_SIZE;
  }
  if (
    typeof rawLimit !== 'number' ||
    !Number.isInteger(rawLimit) ||
    rawLimit < 1 ||
    rawLimit > MAX_CHAT_PAGE_SIZE
  ) {
    throw new ChatServiceError(
      'validation',
      'fetch_messages',
      `Message page limit must be an integer between 1 and ${MAX_CHAT_PAGE_SIZE}.`,
    );
  }
  return rawLimit;
}

function validateCursor(cursor: ChatMessageCursor): ChatMessageCursor {
  const createdAt =
    typeof cursor.createdAt === 'string' ? cursor.createdAt.trim() : '';
  const id = typeof cursor.id === 'string' ? cursor.id.trim() : '';

  if (
    !createdAt ||
    Number.isNaN(Date.parse(createdAt)) ||
    FILTER_UNSAFE_CHARS.test(createdAt)
  ) {
    throw new ChatServiceError(
      'validation',
      'fetch_messages',
      'Invalid pagination cursor timestamp.',
    );
  }

  if (!id || FILTER_UNSAFE_CHARS.test(id)) {
    throw new ChatServiceError(
      'validation',
      'fetch_messages',
      'Invalid pagination cursor message ID.',
    );
  }

  return { createdAt, id };
}

/**
 * Builds the PostgREST compound OR predicate for keyset pagination:
 * `created_at < cursor.createdAt OR (created_at = cursor.createdAt AND id < cursor.id)`
 * Preserves verbatim timestamp precision from Postgres.
 */
export function buildKeysetBeforeFilter(cursor: ChatMessageCursor): string {
  const validated = validateCursor(cursor);
  return `created_at.lt.${validated.createdAt},and(created_at.eq.${validated.createdAt},id.lt.${validated.id})`;
}

/**
 * Normalizes and validates message body using the same trim characters
 * (`space`, `tab`, `\r`, `\n`) as Postgres `btrim(body, E' \t\r\n')`.
 */
export function normalizeChatMessageBody(rawBody: string): string {
  if (typeof rawBody !== 'string') {
    throw new ChatServiceError(
      'validation',
      'send_message',
      'Message text is required.',
    );
  }
  const trimmed = rawBody.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (trimmed.length === 0) {
    throw new ChatServiceError(
      'validation',
      'send_message',
      'Message cannot be empty.',
    );
  }
  if (trimmed.length > MAX_CHAT_MESSAGE_LENGTH) {
    throw new ChatServiceError(
      'validation',
      'send_message',
      `Message cannot exceed ${MAX_CHAT_MESSAGE_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function resolveClientNonce(
  rawNonce: string | null | undefined,
): string | null {
  if (rawNonce === undefined) {
    return generateChatClientNonce();
  }
  if (rawNonce === null) {
    return null;
  }
  const trimmed = typeof rawNonce === 'string' ? rawNonce.trim() : '';
  if (!trimmed || !UUID_PATTERN.test(trimmed)) {
    throw new ChatServiceError(
      'validation',
      'send_message',
      'Client nonce must be a valid UUID.',
    );
  }
  return trimmed;
}

function isFetchInput(
  value: SupabaseClient<Database> | FetchGroupMessagesInput,
): value is FetchGroupMessagesInput {
  return (
    typeof value === 'object' &&
    value !== null &&
    !('from' in value) &&
    'groupId' in value
  );
}

/**
 * Fetches a page of messages for a single group using keyset pagination on
 * `(created_at DESC, id DESC)`, then returns the page in chronological
 * ascending order (oldest first, newest last) for UI consumption.
 */
export async function fetchGroupMessages(
  client: SupabaseClient<Database>,
  input: FetchGroupMessagesInput,
): Promise<FetchGroupMessagesResult>;
export async function fetchGroupMessages(
  input: FetchGroupMessagesInput,
): Promise<FetchGroupMessagesResult>;
export async function fetchGroupMessages(
  clientOrInput: SupabaseClient<Database> | FetchGroupMessagesInput,
  maybeInput?: FetchGroupMessagesInput,
): Promise<FetchGroupMessagesResult> {
  const client = isFetchInput(clientOrInput) ? supabase : clientOrInput;
  const input = isFetchInput(clientOrInput) ? clientOrInput : maybeInput!;

  const groupId = validateGroupId(input.groupId, 'fetch_messages');
  const limit = validateLimit(input.limit);
  const beforeFilter = input.before
    ? buildKeysetBeforeFilter(input.before)
    : null;

  try {
    let query = client
      .from('group_messages')
      .select('*')
      .eq('group_id', groupId);

    if (beforeFilter) {
      query = query.or(beforeFilter);
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);

    if (error) {
      throw mapSupabaseError(error, 'fetch_messages');
    }

    const rows = data ?? [];
    const hasMore = rows.length > limit;
    const boundedDescRows = hasMore ? rows.slice(0, limit) : rows;
    const chronologicalMessages = boundedDescRows
      .slice()
      .reverse()
      .map(mapDbGroupMessageToChatMessage);

    const oldest = chronologicalMessages[0] ?? null;
    const nextCursor =
      hasMore && oldest
        ? { createdAt: oldest.createdAt, id: oldest.id }
        : null;

    return {
      messages: chronologicalMessages,
      hasMore,
      nextCursor,
    };
  } catch (err: unknown) {
    throw mapThrownError(err, 'fetch_messages');
  }
}

async function getTrustedCurrentUserId(
  client: SupabaseClient<Database>,
): Promise<string | null> {
  try {
    if (!client.auth || typeof client.auth.getSession !== 'function') {
      return null;
    }
    const res = await client.auth.getSession();
    return res?.data?.session?.user?.id ?? null;
  } catch {
    return null;
  }
}

async function recoverMessageByClientNonce(
  client: SupabaseClient<Database>,
  groupId: string,
  clientNonce: string,
): Promise<ChatMessage> {
  const currentUserId = await getTrustedCurrentUserId(client);

  let query = client
    .from('group_messages')
    .select('*')
    .eq('group_id', groupId)
    .eq('client_nonce', clientNonce);

  if (currentUserId) {
    query = query.eq('sender_user_id', currentUserId);
  }

  const { data, error } = await query.maybeSingle();

  if (error) {
    const classified = classifyChatFailure(error);
    if (
      classified === 'permission' ||
      classified === 'authentication' ||
      classified === 'network' ||
      classified === 'rate_limit'
    ) {
      throw mapSupabaseError(error, 'nonce_recovery');
    }
    throw new ChatServiceError(
      'duplicate_recovery',
      'nonce_recovery',
      toUserReadableMessage('duplicate_recovery', 'nonce_recovery', error.message),
      (error.code ?? '').trim(),
    );
  }

  if (!data) {
    throw new ChatServiceError(
      'duplicate_recovery',
      'nonce_recovery',
      toUserReadableMessage('duplicate_recovery', 'nonce_recovery', ''),
      '23505',
    );
  }

  if (currentUserId && data.sender_user_id !== currentUserId) {
    throw new ChatServiceError(
      'duplicate_recovery',
      'nonce_recovery',
      toUserReadableMessage('duplicate_recovery', 'nonce_recovery', ''),
      '23505',
    );
  }

  return mapDbGroupMessageToChatMessage(data);
}

function isSendInput(
  value: SupabaseClient<Database> | SendGroupMessageInput,
): value is SendGroupMessageInput {
  return (
    typeof value === 'object' &&
    value !== null &&
    !('from' in value) &&
    'groupId' in value
  );
}

/**
 * Inserts a new group chat message using ONLY `{ group_id, body, client_nonce }`.
 * All sender identity columns, id, and server timestamp are derived by PostgreSQL.
 * If Postgres rejects with `23505` (duplicate `(group_id, sender_user_id, client_nonce)`),
 * recovers the existing persisted row via a scoped SELECT without mutating anything.
 */
export async function sendGroupMessage(
  client: SupabaseClient<Database>,
  input: SendGroupMessageInput,
): Promise<ChatMessage>;
export async function sendGroupMessage(
  input: SendGroupMessageInput,
): Promise<ChatMessage>;
export async function sendGroupMessage(
  clientOrInput: SupabaseClient<Database> | SendGroupMessageInput,
  maybeInput?: SendGroupMessageInput,
): Promise<ChatMessage> {
  const client = isSendInput(clientOrInput) ? supabase : clientOrInput;
  const input = isSendInput(clientOrInput) ? clientOrInput : maybeInput!;

  const groupId = validateGroupId(input.groupId, 'send_message');
  const trimmedBody = normalizeChatMessageBody(input.body);
  const clientNonce = resolveClientNonce(input.clientNonce);

  const insertPayload = {
    group_id: groupId,
    body: trimmedBody,
    client_nonce: clientNonce,
  };

  try {
    const { data, error } = await client
      .from('group_messages')
      .insert(insertPayload)
      .select('*')
      .single();

    if (error) {
      if ((error.code ?? '').trim() === '23505' && clientNonce !== null) {
        return await recoverMessageByClientNonce(client, groupId, clientNonce);
      }
      throw mapSupabaseError(error, 'send_message');
    }

    if (!data) {
      throw new ChatServiceError(
        'database',
        'send_message',
        'Message was not returned after saving.',
      );
    }

    return mapDbGroupMessageToChatMessage(data);
  } catch (err: unknown) {
    throw mapThrownError(err, 'send_message');
  }
}
