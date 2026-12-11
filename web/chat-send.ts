import { useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react';
import type { ChatDetails } from '../shared/contracts/chat.js';
import type { WorkflowId } from '../shared/studio.js';
import { ApiError, errorText } from './api.js';
import { remembered, useChatActions } from './chat-api.js';
import { isOpen } from './chat-cards.js';
import type { Branch, Feedback } from './chat-request.js';
import { mentionPattern } from './chat-timeline.js';
import type { Inputs } from './input-panel.js';
import { navigate } from './router.js';
import { useMode } from './store.js';
import { toast } from './ui.js';

// Chat's sending and scrolling: posting a message with everything attached to it, and keeping
// the newest content in view.

type Send = { state: 'compose' | 'uploading' | 'sending' | 'failed'; error?: string };
type SendEvent = { type: 'upload' | 'send' | 'sent' } | { type: 'fail'; error: string };
const states = { upload: 'uploading', send: 'sending', sent: 'compose' } as const;
const sendStep = (_: Send, event: SendEvent): Send =>
  event.type === 'fail' ? { state: 'failed', error: event.error } : { state: states[event.type] };

const toEnd = () => scrollTo({ top: document.documentElement.scrollHeight });
const editing = (target: EventTarget | null) =>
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
      if ((up || (event.key === ' ' && event.shiftKey)) && !editing(event.target)) pause();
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

type Attached = { feedback?: Feedback; branch?: Branch };
/** Send: upload deferred files, create the chat on first send (or propose the branch draft,
 *  which creates it when needed), apply its settings, then post the message with its mentions,
 *  files and attached request. compose → uploading → sending → sent or failed. */
export function useSend(
  chat: ChatDetails | undefined,
  inputs: Inputs,
  done: (id: string) => void,
  lost: () => void,
) {
  const mode = useMode();
  const actions = useChatActions();
  const [send, dispatch] = useReducer(sendStep, { state: 'compose' });
  async function submit(
    text: string,
    settings: Pick<ChatDetails, 'reasoning'> & { workflow?: WorkflowId },
    attached: Attached,
    binding: (token: string) => { input_id?: string; channel?: 'audio' },
  ) {
    let { feedback } = attached;
    let created: ChatDetails | undefined;
    try {
      dispatch({ type: 'upload' });
      let message = text.trim();
      const references = inputs.items.length ? await inputs.commit() : [];
      for (const { id, asset_id } of references)
        message = message.replaceAll(`(asset:${id})`, `(asset:${asset_id})`);
      dispatch({ type: 'send' });
      const { branch } = attached;
      let current = chat;
      if (branch) {
        current = created = await actions.branch(
          branch.jobs.map((job) => job.id),
          branch.fresh,
        );
        const card = current.groups.find(isOpen)?.cards[0];
        const revision = card?.revisions.at(-1);
        if (card && revision) feedback = { card, revision };
      }
      current ??= created = await actions.create(mode);
      if (current.reasoning !== settings.reasoning)
        current = await actions.settings(current.id, { reasoning: settings.reasoning });
      const found = [...message.matchAll(new RegExp(mentionPattern, 'g'))];
      const bindings = [
        ...new Map(
          found.map(([token, , id = '']) => [token, { token, asset_id: id, ...binding(token) }]),
        ).values(),
      ];
      await actions.send(current.id, {
        text: message,
        assets: [...new Set([...references, ...bindings].map((item) => item.asset_id))],
        mention_bindings: bindings,
        ...(settings.workflow && { workflow: settings.workflow }),
        ...(feedback && {
          card_id: feedback.card.id,
          revision: feedback.revision.number,
          attach_request: true,
        }),
      });
      dispatch({ type: 'sent' });
      done(current.id);
    } catch (error) {
      dispatch({ type: 'fail', error: errorText(error) });
      if (error instanceof ApiError && error.status === 0) lost();
      if (!created) return;
      remembered.set(`draft.${created.id}`, text);
      toast.error(errorText(error));
      navigate(`/chat?chat=${encodeURIComponent(created.id)}`, { replace: true });
    }
  }
  return { ...send, busy: send.state === 'uploading' || send.state === 'sending', submit };
}
