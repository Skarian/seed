import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ChatDetails, ChatMessage } from '../shared/contracts/chat.js';
import { ApiError, errorText } from './api.js';
import { remembered, useChatActions } from './chat-api.js';
import { isOpen, requestToken } from './chat-cards.js';
import type { Branch } from './chat-request.js';
import { mentionPattern, workflowIn } from './chat-timeline.js';
import type { Inputs } from './input-panel.js';
import { navigate } from './router.js';
import { useMode } from './store.js';
import { toast } from './ui.js';

// Chat's sending and scrolling: posting a message with everything attached to it, and keeping
// the newest content in view.

type Send = { state: 'compose' | 'uploading' | 'sending' | 'failed'; error?: string };

const toEnd = () => scrollTo({ top: document.documentElement.scrollHeight });
const isTextInput = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
/** Keeps the newest content in view as it changes or grows. Scrolling, wheeling, dragging or
 *  paging up pauses that; reaching the bottom or sending resumes it. */
export function useFollow(content: RefObject<HTMLElement | null>, signature: string) {
  const following = useRef(true);
  useEffect(() => {
    const root = document.documentElement;
    let last = { top: scrollY, height: root.scrollHeight };
    let touch: number | undefined;
    const pause = () => void (following.current = false);
    const scroll = () => {
      const height = root.scrollHeight;
      if (innerHeight + scrollY >= height - 5) following.current = true;
      else if (scrollY < last.top && height === last.height) pause();
      last = { top: scrollY, height };
    };
    const wheel = (event: WheelEvent) => event.deltaY < 0 && pause();
    const start = (event: TouchEvent) => void (touch = event.touches[0]?.clientY);
    const drag = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y !== undefined && touch !== undefined && y > touch) pause();
      touch = y;
    };
    const key = (event: KeyboardEvent) => {
      const up = ['ArrowUp', 'PageUp', 'Home'].includes(event.key);
      if ((up || (event.key === ' ' && event.shiftKey)) && !isTextInput(event.target)) pause();
    };
    const observer = new ResizeObserver(() => {
      if (following.current) toEnd();
    });
    if (content.current) observer.observe(content.current);
    const listening = new AbortController();
    const passive = { passive: true, signal: listening.signal };
    addEventListener('scroll', scroll, passive);
    addEventListener('wheel', wheel, passive);
    addEventListener('touchstart', start, passive);
    addEventListener('touchmove', drag, passive);
    addEventListener('keydown', key, { signal: listening.signal });
    return () => {
      observer.disconnect();
      listening.abort();
    };
  }, [content]);
  useLayoutEffect(() => {
    if (signature && following.current) toEnd();
  }, [signature]);
  return () => {
    following.current = true;
    toEnd();
  };
}

/** Send: upload deferred files, create the chat on first send (or propose the branch draft,
 *  which creates it when needed, and mention its request), apply its settings, then post the
 *  message with its mentions and files. compose → uploading → sending → sent or failed. */
export function useSend(
  chat: ChatDetails | undefined,
  inputs: Inputs,
  done: (id: string) => void,
  lost: () => void,
  text: string,
  editing?: ChatMessage,
) {
  const mode = useMode();
  const actions = useChatActions();
  const [stopping, setStopping] = useState(false);
  const [send, setSend] = useState<Send>({ state: 'compose' });
  const empty = !text.trim();
  const edit_id = chat?.queued?.find((item) => item.id === editing?.id)?.id;
  const thinking = chat?.activity === 'thinking';
  const resume = !editing && empty && !thinking && !!chat?.queued?.length;
  async function submit(
    reasoning: boolean,
    branch: Branch | undefined,
    binding: (token: string) => { input_id?: string; channel?: 'audio' },
  ) {
    let created: ChatDetails | undefined;
    try {
      if (chat && resume) {
        setSend({ state: 'sending' });
        await actions.sendQueued(chat.id);
        setSend({ state: 'compose' });
        return;
      }
      setSend({ state: 'uploading' });
      let message = text.trim();
      const references = inputs.items.length ? await inputs.commit() : [];
      for (const { id, asset_id } of references)
        message = message.replaceAll(`(asset:${id})`, `(asset:${asset_id})`);
      setSend({ state: 'sending' });
      let current = chat;
      if (branch) {
        current = created = await actions.branch(
          branch.jobs.map((job) => job.id),
          branch.fresh,
        );
        const card = current.groups.find(isOpen)?.cards[0];
        if (card) message = `${requestToken(current, card.id)} ${message}`;
      }
      current ??= created = await actions.create(mode);
      if (current.reasoning !== reasoning)
        current = await actions.settings(current.id, { reasoning });
      const found = [...message.matchAll(new RegExp(mentionPattern, 'g'))];
      const bindings = [
        ...new Map(
          found.map(([token, , id = '']) => [token, { token, asset_id: id, ...binding(token) }]),
        ).values(),
      ];
      const result = await actions.send(current.id, {
        edit_id,
        text: message,
        assets: [...new Set([...references, ...bindings].map((item) => item.asset_id))],
        mention_bindings: bindings,
        workflow: workflowIn(message),
      });
      setSend({ state: 'compose' });
      if (edit_id && result.messages.some((item) => item.id === edit_id)) return;
      done(current.id);
    } catch (error) {
      setSend({ state: 'failed', error: errorText(error) });
      if (error instanceof ApiError && error.status === 0) lost();
      if (!created) return;
      remembered.set(`draft.${created.id}`, text);
      toast.error(errorText(error));
      navigate(`/chat?chat=${encodeURIComponent(created.id)}`, { replace: true });
    }
  }
  async function stop() {
    if (!chat) return;
    setStopping(true);
    try {
      await actions.stop(chat.id);
    } catch (failure) {
      toast.error(errorText(failure));
    } finally {
      setStopping(false);
    }
  }
  return {
    ...send,
    stop: thinking && empty && !editing ? stop : undefined,
    stopping,
    label: edit_id ? 'Update' : resume ? 'Resume' : thinking ? 'Steer' : 'Send',
    stale: editing && !edit_id && send.state !== 'sending',
    hasContent: !empty || resume,
    busy: send.state === 'uploading' || send.state === 'sending',
    submit,
  } as const;
}
