import { useEffect, useRef, useState } from 'react';
import type { Project } from '../api.js';
import { cleanReply } from '../ui.js';
import { jobPhase } from '../../../shared/jobs.js';

/** What screen readers hear in a project, once each: Seed finished a reply (not every streamed word), and results
 * arrived (not those that existed when the project opened). The page is keyed by project, so this starts fresh.
 * Also "/", which jumps to the message box from anywhere in the project, as in chat apps. */
export function useAnnouncements(project: Project | null) {
  const [announce, setAnnounce] = useState('');
  const finished = project?.messages
    .filter(m => m.role === 'assistant' && m.transcript && m.transcript.state !== 'running')
    .at(-1);
  const heard = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!finished) return;
    if (heard.current !== undefined && heard.current !== finished.id && finished.text)
      setAnnounce('Seed replied: ' + cleanReply(finished.text).split(/(?<=[.!?])\s/)[0]);
    heard.current = finished.id;
  }, [finished?.id]);
  const done = project?.jobs.filter(j => jobPhase(j) === 'completed').length,
    seen = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (done === undefined) return;
    const more = done - (seen.current ?? done);
    if (more > 0) setAnnounce(`${more} ${more === 1 ? 'result' : 'results'} ready`);
    seen.current = done;
  }, [done]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const box = document.querySelector<HTMLTextAreaElement>('.composer textarea');
      if (e.key !== '/' || e.defaultPrevented || !box) return;
      if ((e.target as HTMLElement).closest('input,textarea,select,[contenteditable]')) return;
      e.preventDefault();
      box.focus();
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  return announce;
}
