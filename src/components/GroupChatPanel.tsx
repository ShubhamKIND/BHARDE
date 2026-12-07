import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { GroupMember } from '../data/mockData';
import {
  MAX_CHAT_MESSAGE_LENGTH,
  generateChatClientNonce,
  type ChatMessage,
} from '../lib/chatService';
import { useGroupChat } from '../hooks/useGroupChat';
import { ChatIcon, SendIcon } from './Icons';

export interface GroupChatPanelProps {
  readonly groupId: string | null;
  readonly groupName?: string;
  readonly currentUserId: string | null;
  readonly currentUserMemberId?: string | null;
  readonly members?: ReadonlyArray<GroupMember>;
  readonly enabled: boolean;
}

const CHARACTER_WARNING_THRESHOLD = 1600;
const NEAR_BOTTOM_THRESHOLD_PX = 72;

function countTrimmedChars(raw: string): number {
  return raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').length;
}

function formatChatMessageTimestamp(createdAtIso: string): string {
  const parsed = new Date(createdAtIso);
  if (Number.isNaN(parsed.getTime())) {
    return '';
  }

  const now = new Date();
  const isSameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();

  const timePart = parsed.toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  if (isSameDay) {
    return timePart;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    parsed.getFullYear() === yesterday.getFullYear() &&
    parsed.getMonth() === yesterday.getMonth() &&
    parsed.getDate() === yesterday.getDate();

  if (isYesterday) {
    return `Yesterday, ${timePart}`;
  }

  const sameYear = parsed.getFullYear() === now.getFullYear();
  const datePart = parsed.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  });

  return `${datePart}, ${timePart}`;
}

function isScrollContainerNearBottom(el: HTMLElement): boolean {
  const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  return distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
}

export function GroupChatPanel({
  groupId,
  groupName,
  currentUserId,
  currentUserMemberId = null,
  members,
  enabled,
}: GroupChatPanelProps) {
  const composerId = useId();
  const scopeKey = `${currentUserId ?? ''}::${groupId ?? ''}`;

  const {
    messages,
    status,
    error,
    hasMore,
    isLoadingOlder,
    loadOlderError,
    isSending,
    sendError,
    realtimeStatus,
    realtimeError,
    isRefreshing,
    loadOlder,
    sendMessage,
    clearSendError,
    retry,
  } = useGroupChat({
    groupId,
    currentUserId,
    enabled,
  });

  const [draft, setDraft] = useState('');
  const [localValidationError, setLocalValidationError] = useState<string | null>(
    null,
  );
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const [hasNewMessagesBelow, setHasNewMessagesBelow] = useState(false);

  const firstMessageId = messages.length > 0 ? messages[0].id : null;
  const latestMessage =
    messages.length > 0 ? messages[messages.length - 1] : null;
  const latestMessageId = latestMessage?.id ?? null;

  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [prevLatestId, setPrevLatestId] = useState<string | null>(
    latestMessageId,
  );

  const pendingNonceRef = useRef<{
    scopeKey: string;
    body: string;
    nonce: string;
  } | null>(null);

  // Synchronously clear local draft and scroll-unread indicators on group/user switch.
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setPrevLatestId(latestMessageId);
    setDraft('');
    setLocalValidationError(null);
    setIsScrolledUp(false);
    setHasNewMessagesBelow(false);
  } else if (prevLatestId !== latestMessageId) {
    setPrevLatestId(latestMessageId);
    if (
      prevLatestId !== null &&
      latestMessage !== null &&
      isScrolledUp &&
      latestMessage.senderUserId !== currentUserId
    ) {
      setHasNewMessagesBelow(true);
    } else if (!isScrolledUp || latestMessage?.senderUserId === currentUserId) {
      setHasNewMessagesBelow(false);
    }
  }

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const isNearBottomRef = useRef(true);
  const hasScrolledInitialRef = useRef(false);
  const prevScrollScopeRef = useRef(scopeKey);
  const prevTailMessageIdRef = useRef<string | null>(null);
  const pendingPrependScrollRef = useRef<{
    scopeKey: string;
    scrollHeight: number;
    scrollTop: number;
    baselineFirstMessageId: string | null;
    settled: boolean;
  } | null>(null);
  const isSubmittingRef = useRef(false);

  useLayoutEffect(() => {
    return () => {
      pendingPrependScrollRef.current = null;
      pendingNonceRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const el = scrollContainerRef.current;

    if (prevScrollScopeRef.current !== scopeKey) {
      prevScrollScopeRef.current = scopeKey;
      hasScrolledInitialRef.current = false;
      isNearBottomRef.current = true;
      prevTailMessageIdRef.current = null;
      pendingPrependScrollRef.current = null;
      pendingNonceRef.current = null;
    }

    if (!el) return;

    // Preserve reading position after React commits newly prepended older messages.
    const pendingPrepend = pendingPrependScrollRef.current;
    if (pendingPrepend) {
      if (pendingPrepend.scopeKey !== scopeKey) {
        pendingPrependScrollRef.current = null;
      } else if (
        firstMessageId !== null &&
        firstMessageId !== pendingPrepend.baselineFirstMessageId
      ) {
        pendingPrependScrollRef.current = null;
        const delta = el.scrollHeight - pendingPrepend.scrollHeight;
        el.scrollTop = Math.max(0, pendingPrepend.scrollTop + delta);
        isNearBottomRef.current = isScrollContainerNearBottom(el);
        prevTailMessageIdRef.current = latestMessageId;
        return;
      } else if (pendingPrepend.settled && !isLoadingOlder) {
        // Pagination completed or failed without prepending any older messages.
        pendingPrependScrollRef.current = null;
      }
    }

    if (messages.length === 0) {
      prevTailMessageIdRef.current = null;
      return;
    }

    if (!hasScrolledInitialRef.current) {
      hasScrolledInitialRef.current = true;
      isNearBottomRef.current = true;
      el.scrollTop = el.scrollHeight;
      prevTailMessageIdRef.current = latestMessageId;
      return;
    }

    if (latestMessageId !== prevTailMessageIdRef.current) {
      prevTailMessageIdRef.current = latestMessageId;
      const sentByCurrentUser =
        Boolean(currentUserId) &&
        latestMessage?.senderUserId === currentUserId;

      if (isNearBottomRef.current || sentByCurrentUser) {
        isNearBottomRef.current = true;
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [
    currentUserId,
    firstMessageId,
    hasMore,
    isLoadingOlder,
    latestMessage,
    latestMessageId,
    loadOlderError,
    messages.length,
    scopeKey,
  ]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const nearBottom = isScrollContainerNearBottom(el);
    isNearBottomRef.current = nearBottom;
    setIsScrolledUp(!nearBottom);
    if (nearBottom) {
      setHasNewMessagesBelow(false);
    }
  }, []);

  const scrollToLatest = useCallback(() => {
    pendingPrependScrollRef.current = null;
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setIsScrolledUp(false);
    setHasNewMessagesBelow(false);
  }, []);

  const handleLoadOlder = useCallback(async () => {
    const el = scrollContainerRef.current;
    const targetScopeKey = scopeKey;
    if (el) {
      pendingPrependScrollRef.current = {
        scopeKey: targetScopeKey,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        baselineFirstMessageId: firstMessageId,
        settled: false,
      };
    }
    try {
      await loadOlder();
    } catch {
      if (pendingPrependScrollRef.current?.scopeKey === targetScopeKey) {
        pendingPrependScrollRef.current = null;
      }
    } finally {
      if (pendingPrependScrollRef.current?.scopeKey === targetScopeKey) {
        pendingPrependScrollRef.current.settled = true;
      }
    }
  }, [firstMessageId, loadOlder, scopeKey]);

  const trimmedLength = countTrimmedChars(draft);
  const isOverLimit = trimmedLength > MAX_CHAT_MESSAGE_LENGTH;
  const canSend =
    enabled &&
    Boolean(groupId) &&
    Boolean(currentUserId) &&
    !isSending &&
    trimmedLength > 0 &&
    !isOverLimit;

  const submitCurrentDraft = useCallback(async () => {
    if (isSubmittingRef.current || isSending) {
      return;
    }

    const trimmed = draft.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
    if (trimmed.length === 0) {
      return;
    }

    if (trimmed.length > MAX_CHAT_MESSAGE_LENGTH) {
      setLocalValidationError(
        `Message cannot exceed ${MAX_CHAT_MESSAGE_LENGTH.toLocaleString('en-IN')} characters.`,
      );
      return;
    }

    if (!enabled || !groupId || !currentUserId) {
      return;
    }

    // Reuse existing nonce if retrying the identical draft in the same scope; otherwise generate fresh nonce
    let nonceToUse: string;
    if (
      pendingNonceRef.current &&
      pendingNonceRef.current.scopeKey === scopeKey &&
      pendingNonceRef.current.body === trimmed
    ) {
      nonceToUse = pendingNonceRef.current.nonce;
    } else {
      nonceToUse = generateChatClientNonce();
      pendingNonceRef.current = {
        scopeKey,
        body: trimmed,
        nonce: nonceToUse,
      };
    }

    isSubmittingRef.current = true;
    setLocalValidationError(null);
    try {
      await sendMessage(trimmed, nonceToUse);
      pendingNonceRef.current = null;
      setDraft('');
      clearSendError();
      isNearBottomRef.current = true;
      setIsScrolledUp(false);
      setHasNewMessagesBelow(false);
    } catch {
      // Draft and pendingNonceRef are preserved so the member can retry the exact same message with the same nonce.
    } finally {
      isSubmittingRef.current = false;
    }
  }, [
    clearSendError,
    currentUserId,
    draft,
    enabled,
    groupId,
    isSending,
    scopeKey,
    sendMessage,
  ]);

  const handleFormSubmit = useCallback(
    (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      void submitCurrentDraft();
    },
    [submitCurrentDraft],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void submitCurrentDraft();
      }
    },
    [submitCurrentDraft],
  );

  const handleDraftChange = useCallback(
    (nextValue: string) => {
      setDraft(nextValue);
      const nextTrimmed = nextValue.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
      if (
        pendingNonceRef.current &&
        pendingNonceRef.current.body !== nextTrimmed
      ) {
        // Invalidate pending nonce when draft content is edited
        pendingNonceRef.current = null;
      }
      if (localValidationError) {
        const nextLen = countTrimmedChars(nextValue);
        if (nextLen <= MAX_CHAT_MESSAGE_LENGTH) {
          setLocalValidationError(null);
        }
      }
      if (sendError) {
        clearSendError();
      }
    },
    [clearSendError, localValidationError, sendError],
  );

  const handleComposerFocus = useCallback(() => {
    const el = composerRef.current;
    if (!el || typeof el.scrollIntoView !== 'function') return;
    requestAnimationFrame(() => {
      el.scrollIntoView({ block: 'nearest' });
    });
  }, []);

  const showCharacterCount =
    draft.length >= CHARACTER_WARNING_THRESHOLD || isOverLimit;

  const isRealtimeDisconnected =
    realtimeStatus === 'error' ||
    realtimeStatus === 'timed_out' ||
    realtimeStatus === 'closed';

  const headerStatusText = isRefreshing && messages.length > 0
    ? 'Syncing…'
    : realtimeStatus === 'subscribed'
      ? 'Live'
      : realtimeStatus === 'connecting'
        ? 'Connecting…'
        : isRealtimeDisconnected
          ? 'Live updates paused'
          : null;

  const activeMemberCount =
    members?.filter((m) => !groupId || m.groupId === groupId).length ?? 0;

  const activeSendError =
    localValidationError ??
    (isOverLimit
      ? `Message cannot exceed ${MAX_CHAT_MESSAGE_LENGTH.toLocaleString('en-IN')} characters.`
      : sendError);

  const showLoadedRecoveryBanner =
    messages.length > 0 &&
    (Boolean(error) ||
      realtimeStatus === 'error' ||
      realtimeStatus === 'timed_out');

  const recoveryBannerMessage =
    error ?? realtimeError ?? 'Live updates are temporarily paused.';

  const renderMessageItem = (message: ChatMessage) => {
    const isCurrentUser =
      Boolean(currentUserId) && message.senderUserId === currentUserId;
    const isMatchedMember =
      !isCurrentUser &&
      Boolean(currentUserMemberId) &&
      message.senderMemberId === currentUserMemberId;
    const isOwn = isCurrentUser || isMatchedMember;
    const timeLabel = formatChatMessageTimestamp(message.createdAt);

    return (
      <li
        key={message.id}
        data-sender={isOwn ? 'self' : 'other'}
        className={`flex flex-col ${isOwn ? 'items-end' : 'items-start'}`}
      >
        <div
          className={`max-w-[85%] min-w-0 rounded-[var(--radius-card)] px-3.5 py-2.5 sm:max-w-[75%] ${
            isOwn
              ? 'rounded-br-sm bg-[var(--color-ink-black)] text-[var(--color-card-white)]'
              : 'rounded-bl-sm border border-[var(--border-default)] bg-[var(--bg-page)] text-[var(--text-primary)]'
          }`}
        >
          {!isOwn && (
            <p className="mb-1 text-xs font-semibold text-[var(--text-primary)]">
              {message.senderName}
            </p>
          )}
          <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm leading-relaxed">
            {message.body}
          </p>
          {timeLabel && (
            <div
              className={`mt-1 flex items-center gap-1.5 text-[11px] tabular-nums ${
                isOwn
                  ? 'justify-end text-[var(--color-card-white)]/75'
                  : 'justify-start text-[var(--text-secondary)]'
              }`}
            >
              {isOwn && <span className="sr-only">You, </span>}
              <time dateTime={message.createdAt}>{timeLabel}</time>
            </div>
          )}
        </div>
      </li>
    );
  };

  return (
    <div
      className="editorial-card flex h-[clamp(22rem,calc(100dvh-21rem),34rem)] flex-col overflow-hidden md:h-[clamp(26rem,calc(100dvh-19.5rem),40rem)]"
      data-testid="group-chat-panel"
    >
      {/* Conversation Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2.5 sm:px-5">
        <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]">
          <ChatIcon className="h-4 w-4 shrink-0 text-[var(--text-primary)]" />
          <span className="truncate font-medium text-[var(--text-primary)]">
            {groupName ? `${groupName} members` : 'Private group conversation'}
          </span>
          {activeMemberCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="shrink-0 tabular-nums">
                {activeMemberCount}{' '}
                {activeMemberCount === 1 ? 'member' : 'members'}
              </span>
            </>
          )}
        </div>

        {headerStatusText && (
          <div className="flex items-center gap-2 text-xs">
            <span
              role="status"
              aria-live="polite"
              className={`font-medium ${
                realtimeStatus === 'subscribed'
                  ? 'text-[var(--color-success-green)]'
                  : isRealtimeDisconnected
                    ? 'text-[var(--color-warning-amber)]'
                    : 'text-[var(--text-secondary)]'
              }`}
            >
              {headerStatusText}
            </span>
          </div>
        )}
      </div>

      {/* Non-destructive warning banner when loaded messages exist */}
      {showLoadedRecoveryBanner && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-page)] px-4 py-2 text-xs sm:px-5"
        >
          <p className="min-w-0 text-[var(--color-warning-amber)]">
            {recoveryBannerMessage}
          </p>
          <button
            type="button"
            onClick={retry}
            className="min-h-8 shrink-0 px-2 font-semibold text-[var(--text-primary)] underline underline-offset-2 hover:opacity-80"
          >
            Retry
          </button>
        </div>
      )}

      {/* Scrollable Message History */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          aria-label={
            groupName
              ? `${groupName} message history`
              : 'Group message history'
          }
          className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5"
        >
          {status === 'loading' && messages.length === 0 ? (
            <div
              role="status"
              aria-live="polite"
              className="flex h-full min-h-40 flex-col items-center justify-center text-center"
            >
              <p className="text-sm font-medium text-[var(--text-secondary)]">
                Loading group messages…
              </p>
            </div>
          ) : status === 'error' && messages.length === 0 ? (
            <div
              role="alert"
              className="flex h-full min-h-40 flex-col items-center justify-center gap-3 px-2 text-center"
            >
              <p className="max-w-sm text-sm font-medium text-[var(--color-to-give)]">
                {error ?? 'Could not load group messages.'}
              </p>
              <button
                type="button"
                onClick={retry}
                className="inline-flex min-h-11 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
              >
                Retry
              </button>
            </div>
          ) : messages.length === 0 ? (
            <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 px-2 text-center">
              <ChatIcon className="h-6 w-6 text-[var(--text-secondary)]" />
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                No messages yet
              </p>
              <p className="max-w-xs text-xs leading-relaxed text-[var(--text-secondary)]">
                Send a message below to start the conversation
                {groupName ? ` in ${groupName}` : ''}. Only active members of this group can read or reply.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {hasMore && (
                <div className="flex flex-col items-center gap-2 pb-1">
                  <button
                    type="button"
                    disabled={isLoadingOlder}
                    onClick={() => void handleLoadOlder()}
                    className="inline-flex min-h-11 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-60"
                  >
                    {isLoadingOlder
                      ? 'Loading older messages…'
                      : 'Load older messages'}
                  </button>
                  {loadOlderError && (
                    <div
                      role="alert"
                      className="flex items-center gap-2 text-xs text-[var(--color-to-give)]"
                    >
                      <span>{loadOlderError}</span>
                      <button
                        type="button"
                        onClick={() => void handleLoadOlder()}
                        className="font-semibold underline underline-offset-2"
                      >
                        Retry
                      </button>
                    </div>
                  )}
                </div>
              )}

              <ul
                role="list"
                aria-label="Messages"
                className="m-0 flex list-none flex-col gap-2.5 p-0"
              >
                {messages.map(renderMessageItem)}
              </ul>
            </div>
          )}
        </div>

        {hasNewMessagesBelow && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-4">
            <button
              type="button"
              onClick={scrollToLatest}
              className="pointer-events-auto inline-flex min-h-9 items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--color-ink-black)] px-3.5 py-1.5 text-xs font-semibold text-[var(--color-card-white)] shadow-sm transition-opacity hover:opacity-90"
            >
              <span>New messages</span>
              <span aria-hidden="true">↓</span>
            </button>
          </div>
        )}
      </div>

      {/* Bottom-Anchored Composer */}
      <form
        onSubmit={handleFormSubmit}
        className="border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-3 sm:px-4"
        noValidate
      >
        {activeSendError && (
          <div
            role="alert"
            className="mb-2 flex items-center justify-between gap-2 rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3 py-2 text-xs text-[var(--color-to-give)]"
          >
            <span>{activeSendError}</span>
            {sendError && !localValidationError && !isOverLimit && (
              <button
                type="button"
                onClick={clearSendError}
                className="shrink-0 font-semibold underline underline-offset-2"
              >
                Dismiss
              </button>
            )}
          </div>
        )}

        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <label htmlFor={composerId} className="sr-only">
              Message {groupName ?? 'group'}
            </label>
            <textarea
              ref={composerRef}
              id={composerId}
              rows={1}
              value={draft}
              disabled={!enabled || !groupId || !currentUserId}
              onChange={(e) => handleDraftChange(e.target.value)}
              onKeyDown={handleKeyDown}
              onFocus={handleComposerFocus}
              enterKeyHint="send"
              placeholder={
                groupName
                  ? `Message ${groupName}…`
                  : 'Write a message…'
              }
              aria-invalid={isOverLimit || Boolean(activeSendError) || undefined}
              className="block max-h-28 min-h-11 w-full resize-none overflow-y-auto rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] px-3.5 py-2.5 text-sm leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--text-primary)] disabled:opacity-60"
            />
          </div>

          <button
            type="submit"
            disabled={!canSend}
            aria-label={isSending ? 'Sending message' : 'Send message'}
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-45"
          >
            <SendIcon className="h-4 w-4 shrink-0" />
            <span className="hidden sm:inline">
              {isSending ? 'Sending…' : 'Send'}
            </span>
          </button>
        </div>

        {showCharacterCount && (
          <div className="mt-1.5 flex justify-end">
            <span
              className={`text-[11px] tabular-nums ${
                isOverLimit
                  ? 'font-semibold text-[var(--color-to-give)]'
                  : 'text-[var(--text-secondary)]'
              }`}
            >
              {trimmedLength.toLocaleString('en-IN')} /{' '}
              {MAX_CHAT_MESSAGE_LENGTH.toLocaleString('en-IN')}
            </span>
          </div>
        )}
      </form>
    </div>
  );
}
