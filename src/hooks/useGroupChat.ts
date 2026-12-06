/**
 * BHARDE — useGroupChat Hook & Realtime Synchronization (Phase C5.3)
 *
 * Manages group-scoped persisted chat messages, keyset pagination,
 * Supabase Realtime `INSERT` synchronization, and reconnect/foreground
 * catch-up for a single active group and authenticated user.
 *
 * Design & Safety Guarantees:
 * - Zero UI coupling and zero financial/payment/ledger imports.
 * - Requires both `groupId` and `currentUserId`, plus `enabled !== false`.
 * - Synchronously resets state on `groupId` or `currentUserId` transitions.
 * - Establishes a group-filtered Realtime subscription (`group_id=eq.<groupId>`)
 *   before triggering initial fetch upon `SUBSCRIBED` (with fallback fetch on
 *   `CHANNEL_ERROR`/`TIMED_OUT` so persisted history remains readable).
 * - Deduplicates by persisted `id` and `(senderUserId, clientNonce)` while
 *   preserving chronological ascending order `(createdAt ASC, id ASC)`.
 * - Reconnect (`SUBSCRIBED`), browser `online`, and `visibilitychange`
 *   catch-up fetches merge without clearing existing loaded messages on error.
 * - Cleans up channels, browser listeners, and in-flight sequence guards on
 *   disable, group switch, user switch, or unmount.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../types/database.types';
import { supabase } from '../lib/supabase';
import {
  ChatServiceError,
  DEFAULT_CHAT_PAGE_SIZE,
  fetchGroupMessages,
  mapDbGroupMessageToChatMessage,
  sendGroupMessage,
  type ChatFailureKind,
  type ChatMessage,
  type ChatMessageCursor,
  type DbGroupMessageRow,
} from '../lib/chatService';

export type ChatLoadStatus = 'idle' | 'loading' | 'success' | 'empty' | 'error';

export type ChatRealtimeStatus =
  | 'idle'
  | 'connecting'
  | 'subscribed'
  | 'error'
  | 'timed_out'
  | 'closed';

export interface UseGroupChatOptions {
  /** Active group UUID/ID, or null when no group is selected. */
  readonly groupId: string | null;
  /** Authenticated user ID (`auth.uid()`), or null when signed out. */
  readonly currentUserId: string | null;
  /**
   * Controls whether fetching and Realtime synchronization are active.
   * Callers should pass `true` only when the Chat section is visible.
   * Defaults to `true`.
   */
  readonly enabled?: boolean;
  /** Keyset page size (`1..100`). Defaults to `DEFAULT_CHAT_PAGE_SIZE` (50). */
  readonly pageSize?: number;
  /** Optional Supabase client override (defaults to singleton `supabase`). */
  readonly client?: SupabaseClient<Database>;
}

export interface UseGroupChatResult {
  /** Persisted messages in chronological order (oldest first, newest last). */
  readonly messages: ReadonlyArray<ChatMessage>;
  /** Initial/feed load state (`'idle' | 'loading' | 'success' | 'empty' | 'error'`). */
  readonly status: ChatLoadStatus;
  /** User-readable error from initial load or catch-up refresh, if any. */
  readonly error: string | null;
  /** Classified failure kind for `error`. */
  readonly errorKind: ChatFailureKind | null;
  /** True when older messages may exist before the earliest loaded message. */
  readonly hasMore: boolean;
  /** True while an older-page keyset fetch is in flight. */
  readonly isLoadingOlder: boolean;
  /** Error message from the most recent failed `loadOlder` call, if any. */
  readonly loadOlderError: string | null;
  /** True while a `sendMessage` call is in flight. */
  readonly isSending: boolean;
  /** Error message from the most recent failed `sendMessage` call, if any. */
  readonly sendError: string | null;
  /** Classified failure kind for `sendError`. */
  readonly sendErrorKind: ChatFailureKind | null;
  /** Current Realtime channel connection state. */
  readonly realtimeStatus: ChatRealtimeStatus;
  /** Realtime subscription error message, if any. */
  readonly realtimeError: string | null;
  /** True while a reconnect/foreground/manual catch-up fetch is in flight. */
  readonly isRefreshing: boolean;
  /** Loads an earlier page using the oldest known `(createdAt, id)` cursor. */
  readonly loadOlder: () => Promise<void>;
  /**
   * Sends a message via `chatService.sendGroupMessage`, returning the persisted
   * `ChatMessage` and merging it safely without duplicating Realtime echoes.
   */
  readonly sendMessage: (
    body: string,
    clientNonce?: string | null,
  ) => Promise<ChatMessage>;
  /** Clears `sendError` and `sendErrorKind`. */
  readonly clearSendError: () => void;
  /** Re-establishes subscription and reloads latest persisted messages. */
  readonly retry: () => void;
  /** Runs an immediate catch-up fetch for the active group if enabled. */
  readonly refreshLatest: () => Promise<void>;
}

function compareMessagesChronologically(
  a: ChatMessage,
  b: ChatMessage,
): number {
  const aMs = Date.parse(a.createdAt);
  const bMs = Date.parse(b.createdAt);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return aMs < bMs ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

/**
 * Pure deterministic merge for chat messages:
 * - Filters out any message not belonging to `expectedGroupId` when supplied.
 * - Deduplicates by `id` and by `(senderUserId, clientNonce)` when non-null.
 * - Preserves chronological ascending order `(createdAt ASC, id ASC)`.
 */
export function mergeChatMessages(
  existing: ReadonlyArray<ChatMessage>,
  incoming: ReadonlyArray<ChatMessage>,
  expectedGroupId?: string | null,
): ChatMessage[] {
  const merged: ChatMessage[] = [];
  const indexById = new Map<string, number>();
  const indexBySenderNonce = new Map<string, number>();

  const upsert = (msg: ChatMessage) => {
    if (expectedGroupId && msg.groupId !== expectedGroupId) {
      return;
    }

    const nonceKey =
      msg.clientNonce !== null && msg.clientNonce !== ''
        ? `${msg.senderUserId}::${msg.clientNonce}`
        : null;

    const existingIdx =
      indexById.get(msg.id) ??
      (nonceKey ? indexBySenderNonce.get(nonceKey) : undefined);

    if (existingIdx !== undefined) {
      merged[existingIdx] = msg;
      indexById.set(msg.id, existingIdx);
      if (nonceKey) {
        indexBySenderNonce.set(nonceKey, existingIdx);
      }
      return;
    }

    const nextIdx = merged.length;
    merged.push(msg);
    indexById.set(msg.id, nextIdx);
    if (nonceKey) {
      indexBySenderNonce.set(nonceKey, nextIdx);
    }
  };

  for (const msg of existing) {
    upsert(msg);
  }
  for (const msg of incoming) {
    upsert(msg);
  }

  merged.sort(compareMessagesChronologically);
  return merged;
}

function normalizeError(
  err: unknown,
  operation: 'fetch_messages' | 'send_message',
  fallbackMessage: string,
): { message: string; kind: ChatFailureKind } {
  if (err instanceof ChatServiceError) {
    return { message: err.message, kind: err.kind };
  }
  const message =
    err instanceof Error && err.message ? err.message : fallbackMessage;
  return {
    message,
    kind: operation === 'send_message' ? 'unknown' : 'unknown',
  };
}

function getCursorFromMessages(
  messages: ReadonlyArray<ChatMessage>,
): ChatMessageCursor | null {
  const oldest = messages[0];
  return oldest ? { createdAt: oldest.createdAt, id: oldest.id } : null;
}

export function useGroupChat({
  groupId,
  currentUserId,
  enabled = true,
  pageSize = DEFAULT_CHAT_PAGE_SIZE,
  client,
}: UseGroupChatOptions): UseGroupChatResult {
  const activeClient = client ?? supabase;
  const rawReactId = useId();
  const hookInstanceId = rawReactId.replace(/[^a-zA-Z0-9_-]/g, '') || 'chat';

  const normalizedGroupId =
    typeof groupId === 'string' && groupId.trim().length > 0
      ? groupId.trim()
      : null;
  const normalizedUserId =
    typeof currentUserId === 'string' && currentUserId.trim().length > 0
      ? currentUserId.trim()
      : null;

  const isActive = Boolean(enabled && normalizedGroupId && normalizedUserId);
  const identityKey = `${normalizedUserId ?? ''}::${normalizedGroupId ?? ''}`;

  const [messages, setMessages] = useState<ReadonlyArray<ChatMessage>>([]);
  const [status, setStatus] = useState<ChatLoadStatus>(
    isActive ? 'loading' : 'idle',
  );
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<ChatFailureKind | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [loadOlderError, setLoadOlderError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendErrorKind, setSendErrorKind] = useState<ChatFailureKind | null>(
    null,
  );
  const [realtimeStatus, setRealtimeStatus] = useState<ChatRealtimeStatus>(
    isActive ? 'connecting' : 'idle',
  );
  const [realtimeError, setRealtimeError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [retryNonce, setRetryNonce] = useState(0);
  const [prevIdentityKey, setPrevIdentityKey] = useState(identityKey);
  const [prevIsActive, setPrevIsActive] = useState(isActive);

  // Synchronous state reset when groupId or currentUserId changes
  if (prevIdentityKey !== identityKey) {
    setPrevIdentityKey(identityKey);
    setPrevIsActive(isActive);
    setMessages([]);
    setStatus(isActive ? 'loading' : 'idle');
    setError(null);
    setErrorKind(null);
    setHasMore(false);
    setIsLoadingOlder(false);
    setLoadOlderError(null);
    setIsSending(false);
    setSendError(null);
    setSendErrorKind(null);
    setRealtimeStatus(isActive ? 'connecting' : 'idle');
    setRealtimeError(null);
    setIsRefreshing(false);
  } else if (prevIsActive !== isActive) {
    setPrevIsActive(isActive);
    if (!isActive) {
      setRealtimeStatus('idle');
      setRealtimeError(null);
      setIsRefreshing(false);
      setIsLoadingOlder(false);
      setIsSending(false);
    } else {
      setRealtimeStatus('connecting');
      setRealtimeError(null);
      setError(null);
      setErrorKind(null);
      if (messages.length === 0) {
        setStatus('loading');
      }
    }
  }

  // Imperative race-protection refs (mutated only in effects & async handlers)
  const sessionSeqRef = useRef(0);
  const catchUpSeqRef = useRef(0);
  const activeIdentityRef = useRef(identityKey);
  const hasMessagesRef = useRef(false);
  const hasInitializedPaginationRef = useRef(false);
  const oldestCursorRef = useRef<ChatMessageCursor | null>(null);
  const isLoadingOlderRef = useRef(false);
  const isSendingRef = useRef(false);

  useEffect(() => {
    activeIdentityRef.current = identityKey;
    hasMessagesRef.current = false;
    hasInitializedPaginationRef.current = false;
    oldestCursorRef.current = null;
    isLoadingOlderRef.current = false;
    isSendingRef.current = false;
  }, [identityKey]);

  const executeCatchUpFetch = useCallback(
    async (
      targetGroupId: string,
      targetIdentityKey: string,
      sessionId: number,
      isEffectCancelled: () => boolean,
    ) => {
      const fetchSeq = ++catchUpSeqRef.current;
      const isInitialForScope = !hasInitializedPaginationRef.current;
      setIsRefreshing(true);

      try {
        const res = await fetchGroupMessages(activeClient, {
          groupId: targetGroupId,
          limit: pageSize,
        });

        if (
          isEffectCancelled() ||
          sessionId !== sessionSeqRef.current ||
          fetchSeq !== catchUpSeqRef.current ||
          activeIdentityRef.current !== targetIdentityKey
        ) {
          return;
        }

        const fetchedHadMessages = res.messages.length > 0;
        if (fetchedHadMessages) {
          hasMessagesRef.current = true;
        }

        setMessages((prev) =>
          mergeChatMessages(prev, res.messages, targetGroupId),
        );

        if (isInitialForScope) {
          hasInitializedPaginationRef.current = true;
          oldestCursorRef.current =
            res.nextCursor ?? getCursorFromMessages(res.messages);
          setHasMore(res.hasMore);
        }

        setError(null);
        setErrorKind(null);
        setStatus(hasMessagesRef.current ? 'success' : 'empty');
      } catch (err: unknown) {
        if (
          isEffectCancelled() ||
          sessionId !== sessionSeqRef.current ||
          fetchSeq !== catchUpSeqRef.current ||
          activeIdentityRef.current !== targetIdentityKey
        ) {
          return;
        }

        const normalized = normalizeError(
          err,
          'fetch_messages',
          'Could not load group messages.',
        );
        setError(normalized.message);
        setErrorKind(normalized.kind);

        // Preserve already-loaded feed if a reconnect/foreground catch-up fails.
        if (!hasMessagesRef.current) {
          setStatus('error');
        }
      } finally {
        if (
          !isEffectCancelled() &&
          sessionId === sessionSeqRef.current &&
          fetchSeq === catchUpSeqRef.current
        ) {
          setIsRefreshing(false);
        }
      }
    },
    [activeClient, pageSize],
  );

  // Realtime subscription + SUBSCRIBED initial fetch + foreground/online recovery
  useEffect(() => {
    if (!isActive || !normalizedGroupId || !normalizedUserId) {
      sessionSeqRef.current += 1;
      return;
    }

    const sessionId = ++sessionSeqRef.current;
    const effectIdentityKey = identityKey;
    let cancelled = false;
    let initialFetchAttempted = false;
    const isEffectCancelled = () => cancelled;

    const triggerCatchUp = () => {
      initialFetchAttempted = true;
      void executeCatchUpFetch(
        normalizedGroupId,
        effectIdentityKey,
        sessionId,
        isEffectCancelled,
      );
    };

    const channelName = `group-chat:${normalizedGroupId}:${hookInstanceId}`;
    let channel: RealtimeChannel | null = null;

    if (typeof activeClient.channel === 'function') {
      channel = activeClient
        .channel(channelName)
        .on<DbGroupMessageRow>(
          'postgres_changes',
          {
            event: 'INSERT',
            schema: 'public',
            table: 'group_messages',
            filter: `group_id=eq.${normalizedGroupId}`,
          },
          (payload) => {
            if (
              cancelled ||
              sessionId !== sessionSeqRef.current ||
              activeIdentityRef.current !== effectIdentityKey
            ) {
              return;
            }
            const rawRow = payload?.new;
            if (!rawRow || typeof rawRow !== 'object') {
              return;
            }
            const row = rawRow as DbGroupMessageRow;
            if (row.group_id !== normalizedGroupId) {
              return;
            }

            const incoming = mapDbGroupMessageToChatMessage(row);
            hasMessagesRef.current = true;
            setMessages((prev) =>
              mergeChatMessages(prev, [incoming], normalizedGroupId),
            );
            setStatus('success');
          },
        )
        .subscribe((subStatus, err) => {
          if (
            cancelled ||
            sessionId !== sessionSeqRef.current ||
            activeIdentityRef.current !== effectIdentityKey
          ) {
            return;
          }

          if (subStatus === 'SUBSCRIBED') {
            setRealtimeStatus('subscribed');
            setRealtimeError(null);
            triggerCatchUp();
          } else if (subStatus === 'CHANNEL_ERROR') {
            setRealtimeStatus('error');
            setRealtimeError(
              err?.message || 'Realtime connection error. Live updates paused.',
            );
            if (!initialFetchAttempted) {
              triggerCatchUp();
            }
          } else if (subStatus === 'TIMED_OUT') {
            setRealtimeStatus('timed_out');
            setRealtimeError(
              err?.message || 'Realtime connection timed out. Live updates paused.',
            );
            if (!initialFetchAttempted) {
              triggerCatchUp();
            }
          } else if (subStatus === 'CLOSED') {
            setRealtimeStatus('closed');
          }
        });
    } else {
      // Defensive fallback if an external test stub omits `.channel()`
      queueMicrotask(() => {
        if (!cancelled && sessionId === sessionSeqRef.current) {
          setRealtimeStatus('error');
          setRealtimeError('Realtime client unavailable.');
          triggerCatchUp();
        }
      });
    }

    const handleVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        !cancelled &&
        sessionId === sessionSeqRef.current
      ) {
        triggerCatchUp();
      }
    };

    const handleOnline = () => {
      if (!cancelled && sessionId === sessionSeqRef.current) {
        triggerCatchUp();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
    }

    return () => {
      cancelled = true;
      sessionSeqRef.current += 1;
      isLoadingOlderRef.current = false;
      isSendingRef.current = false;

      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }

      if (channel) {
        if (typeof activeClient.removeChannel === 'function') {
          void activeClient.removeChannel(channel);
        } else if (typeof channel.unsubscribe === 'function') {
          void channel.unsubscribe();
        }
      }
    };
  }, [
    isActive,
    normalizedGroupId,
    normalizedUserId,
    identityKey,
    hookInstanceId,
    activeClient,
    executeCatchUpFetch,
    retryNonce,
  ]);

  const loadOlder = useCallback(async () => {
    if (
      !isActive ||
      !normalizedGroupId ||
      !hasMore ||
      !oldestCursorRef.current ||
      isLoadingOlderRef.current
    ) {
      return;
    }

    const sessionId = sessionSeqRef.current;
    const targetIdentityKey = identityKey;
    const cursor = oldestCursorRef.current;

    isLoadingOlderRef.current = true;
    setIsLoadingOlder(true);
    setLoadOlderError(null);

    try {
      const res = await fetchGroupMessages(activeClient, {
        groupId: normalizedGroupId,
        limit: pageSize,
        before: cursor,
      });

      if (
        sessionId !== sessionSeqRef.current ||
        activeIdentityRef.current !== targetIdentityKey
      ) {
        return;
      }

      if (res.messages.length > 0) {
        hasMessagesRef.current = true;
        setMessages((prev) =>
          mergeChatMessages(prev, res.messages, normalizedGroupId),
        );
        oldestCursorRef.current =
          res.nextCursor ?? getCursorFromMessages(res.messages);
        setStatus('success');
      }
      setHasMore(res.hasMore);
    } catch (err: unknown) {
      if (
        sessionId !== sessionSeqRef.current ||
        activeIdentityRef.current !== targetIdentityKey
      ) {
        return;
      }
      const normalized = normalizeError(
        err,
        'fetch_messages',
        'Could not load earlier messages.',
      );
      setLoadOlderError(normalized.message);
    } finally {
      if (
        sessionId === sessionSeqRef.current &&
        activeIdentityRef.current === targetIdentityKey
      ) {
        isLoadingOlderRef.current = false;
        setIsLoadingOlder(false);
      }
    }
  }, [activeClient, hasMore, identityKey, isActive, normalizedGroupId, pageSize]);

  const sendMessage = useCallback(
    async (
      body: string,
      clientNonce?: string | null,
    ): Promise<ChatMessage> => {
      if (!isActive || !normalizedGroupId || !normalizedUserId) {
        const err = new ChatServiceError(
          'permission',
          'send_message',
          'You must be an active member of this group to send messages.',
        );
        setSendError(err.message);
        setSendErrorKind(err.kind);
        throw err;
      }

      if (isSendingRef.current) {
        const err = new ChatServiceError(
          'validation',
          'send_message',
          'A message is already being sent.',
        );
        throw err;
      }

      const sessionId = sessionSeqRef.current;
      const targetIdentityKey = identityKey;
      const targetGroupId = normalizedGroupId;

      isSendingRef.current = true;
      setIsSending(true);
      setSendError(null);
      setSendErrorKind(null);

      try {
        const persisted = await sendGroupMessage(activeClient, {
          groupId: targetGroupId,
          body,
          clientNonce,
        });

        if (
          sessionId === sessionSeqRef.current &&
          activeIdentityRef.current === targetIdentityKey
        ) {
          hasMessagesRef.current = true;
          setMessages((prev) =>
            mergeChatMessages(prev, [persisted], targetGroupId),
          );
          setStatus('success');
        }

        return persisted;
      } catch (err: unknown) {
        if (
          sessionId === sessionSeqRef.current &&
          activeIdentityRef.current === targetIdentityKey
        ) {
          const normalized = normalizeError(
            err,
            'send_message',
            'Could not send message.',
          );
          setSendError(normalized.message);
          setSendErrorKind(normalized.kind);
        }
        throw err;
      } finally {
        if (
          sessionId === sessionSeqRef.current &&
          activeIdentityRef.current === targetIdentityKey
        ) {
          isSendingRef.current = false;
          setIsSending(false);
        }
      }
    },
    [activeClient, identityKey, isActive, normalizedGroupId, normalizedUserId],
  );

  const clearSendError = useCallback(() => {
    setSendError(null);
    setSendErrorKind(null);
  }, []);

  const retry = useCallback(() => {
    if (!isActive) return;
    setError(null);
    setErrorKind(null);
    setRealtimeError(null);
    setRealtimeStatus('connecting');
    if (!hasMessagesRef.current) {
      setStatus('loading');
    }
    setRetryNonce((n) => n + 1);
  }, [isActive]);

  const refreshLatest = useCallback(async () => {
    if (!isActive || !normalizedGroupId) return;
    const sessionId = sessionSeqRef.current;
    const targetIdentityKey = identityKey;
    await executeCatchUpFetch(
      normalizedGroupId,
      targetIdentityKey,
      sessionId,
      () =>
        sessionId !== sessionSeqRef.current ||
        activeIdentityRef.current !== targetIdentityKey,
    );
  }, [executeCatchUpFetch, identityKey, isActive, normalizedGroupId]);

  return {
    messages,
    status,
    error,
    errorKind,
    hasMore,
    isLoadingOlder,
    loadOlderError,
    isSending,
    sendError,
    sendErrorKind,
    realtimeStatus,
    realtimeError,
    isRefreshing,
    loadOlder,
    sendMessage,
    clearSendError,
    retry,
    refreshLatest,
  };
}
