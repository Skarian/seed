/** What a project page does: send, make, revise and hand results over, with the one question that can stand in the
 * way (a GPU to rent, or a waiting plan to keep). `busy` names the request in flight; `problem` the last one failed. */
import { useEffect, useRef, useState } from 'react';
import { projects as projectsApi, randomKey, kindOf, isVideoKind } from '../api.js';
import type { ChatCard, ChatGroup, ChatMessage, ImageRequest, Project, WorkerClass } from '../api.js';
import { currentProject, putProject, useApp } from '../data.js';
import { latest, titleOf, outputNoun, estimateSeconds, assetName } from '../format.js';
import { buildRequest, type Attachment, type MakeSettings } from './requests.js';
import { isOpenPlan, lastUserMessage, titleFromPrompt, checkRequest } from './timeline.js';
import { revisable } from './plan.js';
import { planMoved, planSeconds, planStatus } from './planStatus.js';
import { readiness } from './readiness.js';
import { useStyleList } from './styles.js';
import { useComposerState } from './useComposerState.js';
import type { useConversationScroll } from './useConversationScroll.js';
import * as drafts from './drafts.js';

/** Asked before going on: rent a GPU for a make, or keep the open plan for later and start a new one. One at a time. */
export type Pending =
  | { ask: 'gpu'; role: WorkerClass; action: string; seconds?: number | null; then: () => Promise<unknown> }
  | { ask: 'keep-plan'; label: string; run: () => Promise<unknown> };
type Rental = Omit<Extract<Pending, { ask: 'gpu' }>, 'ask' | 'then'>;
type Scroll = ReturnType<typeof useConversationScroll>;

export function useProjectActions(id: string, project: Project | null, scroll: Scroll) {
  const app = useApp();
  // The style list is null until it loads: until then a styled draft is not called ready.
  const catalog = useStyleList(app.mode);
  const plan = project?.groups.find(isOpenPlan);
  // Composer state survives navigation per project.
  const composer = useComposerState(id, plan);
  const { text, setText, setMode, settings, setSettings, attachments, setAttachments, context, setContext } = composer;
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(''),
    [problem, setProblem] = useState('');
  // A message written while Seed replies waits and sends itself when the reply ends (takes still rendering do not hold it).
  const [queued, setQueued] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const focusComposer = () => setFocusToken(t => t + 1);
  const replying = project ? ['thinking', 'preparing'].includes(project.activity) : false;
  const lastSent = useRef<{ text: string; assets: string[] } | null>(null);
  const readyFor = (r: ImageRequest) => readiness(r, app.pool, catalog);
  const readyOf = (c: ChatCard) => readyFor(latest(c).request);
  const status = plan && project && planStatus(project, plan, composer.selection, composer.acknowledged, readyOf);

  async function run(label: string, fn: () => Promise<Project | void>) {
    setBusy(label);
    setProblem('');
    try {
      const value = await fn();
      if (value) putProject(value);
      app.refreshTasks();
      app.refreshProjects();
      return true;
    } catch (e) {
      setProblem((e as Error).message);
      return false;
    } finally {
      setBusy('');
    }
  }
  /** Sends a message written by one of Seed's own buttons. */
  const ask = (text: string, assets: string[] = []) =>
    run('', () => projectsApi.send(currentProject(id) ?? project!, { text, assets }));
  /** After a send or a direct make: the box empties, and a Refine, Animate or draft target goes back to the plan. */
  const sent = () => {
    setText('');
    setAttachments([]);
    setContext(c =>
      ['using', 'draft', 'keep'].includes(c.type) ? { type: c.type === 'using' && plan ? 'plan' : 'talk' } : c,
    );
  };
  /** Runs an action that needs a new plan; if one is open, ask first. Never discards or runs the open plan silently. */
  const needsNewPlan = (label: string, action: () => Promise<unknown>) =>
    plan ? setPending({ ask: 'keep-plan', label, run: action }) : void action();
  /** The owner's decision on a draft as it is now. */
  const decide = (c: ChatCard, approved: boolean) =>
    ({ card: c.id, revision: latest(c).number, decision: approved ? 'approved' : 'denied' }) as const;
  const setAside = (g: ChatGroup = plan!) => {
    const decisions = g.cards.map(c => decide(c, false));
    return run('Setting the plan aside', () => projectsApi.decide(id, g.id, decisions));
  };
  /** Asks to rent each GPU a make needs, in turn, then makes it. */
  async function rent(gpus: Rental[], go: () => Promise<unknown>) {
    const [first, ...rest] = gpus;
    if (first) setPending({ ask: 'gpu', ...first, then: () => rent(rest, go) });
    else await go();
  }
  /** Makes a request directly once a GPU can run it (`r` decides where): a blocked one says why. */
  function makeNow(r: ImageRequest, count: number, request: Record<string, unknown> = r, after?: () => void) {
    if (!project) return;
    const need = readyFor(r);
    if (need.blocked) return setProblem(need.label);
    const action = 'make ' + outputNoun(r, count),
      seconds = estimateSeconds(project.jobs, r.workflow, count);
    void rent(need.needs ? [{ role: need.needs, action, seconds }] : [], async () => {
      if (await run('Starting', () => projectsApi.makeDirect(id, request, randomKey()))) after?.();
    });
  }
  /** Make directly from the composer: approved as written, runs at once (after GPU consent if needed). */
  function makeDirect() {
    const inputs = drafts.directInputs(settings.kind, attachments, context);
    const request = buildRequest(settings, text, inputs, titleFromPrompt(text)) as unknown as ImageRequest;
    makeNow(request, settings.count, request, sent);
  }
  /** Make the open plan: one decision for every draft, after consent for each GPU it needs (image first). */
  function makePlan(only?: 'image') {
    if (!plan || !status) return;
    // "Make 2 images" in a mixed plan leaves its clips saved (Bring back) instead of making them.
    const chosen = status.selectedCards.filter(c => !only || !isVideoKind(kindOf[latest(c).request.workflow]));
    if (!chosen.length) return;
    const decisions = plan.cards.map(c => decide(c, chosen.includes(c)));
    const needs = (c: ChatCard) => readyOf(c).needs;
    const roles = [...new Set(chosen.map(needs).filter((r): r is WorkerClass => !!r))].sort();
    const rentals = roles.map((role, i) => {
      const these = chosen.filter(c => needs(c) === role),
        outputs = these.reduce((n, c) => n + latest(c).request.count, 0);
      const action = 'make ' + outputNoun(latest(these[0]!).request, outputs);
      const next = roles.length > 1 && i === 0 ? ' (the clips need a video GPU next)' : '';
      return { role, action: action + next, seconds: planSeconds(project!.jobs, these) };
    });
    void rent(rentals, async () => {
      // Seed may have revised the plan while the GPU question was open: make only the drafts the owner saw.
      const now = currentProject(id)?.groups.find(g => g.id === plan.id);
      if (planMoved(now, decisions)) {
        setProblem('Seed changed the plan while you were deciding. Check the drafts, then choose Make again.');
        return scroll.setFlash(plan.id);
      }
      if (await run('Making', () => projectsApi.decide(id, plan.id, decisions))) scroll.setFlash(plan.id);
    });
  }

  useEffect(() => {
    if (queued && project && !replying) {
      setQueued(false);
      // The reply may have changed the project (choosing a kind does): read it first, so the send is not refused as stale.
      if (text.trim())
        void projectsApi
          .get(id)
          .then(putProject)
          .then(send, () => send());
    }
  }, [queued, replying, Boolean(project)]);
  async function send() {
    if (!project) return;
    const { body, assets, extra, kind } = drafts.outgoingMessage(context, text, attachments);
    // A plan can hold several kinds of work: an animation or edit of a result joins the waiting plan as its own draft.
    const addToPlan = context.type === 'using' && Boolean(plan);
    lastSent.current = { text: body, assets };
    scroll.follow.current = true;
    const ok = await run('', async () => {
      // Always send against the newest version (a plan may have just been set aside). If the kind can't be set, the
      // agent can still choose it.
      let current = currentProject(id) ?? project;
      if (kind && !addToPlan && current.workflow !== kind)
        current = await projectsApi.setKind(current, kind).catch(() => current);
      return projectsApi.send(current, { text: body, assets: [...new Set(assets)], ...extra });
    });
    if (ok) sent();
  }
  const last = () => lastSent.current ?? lastUserMessage(project);
  /** Puts words in the message box, ready to change and send. */
  const draftText = (words: string) => {
    setText(words);
    focusComposer();
  };
  /** Puts a draft into Make: its words, settings and inputs, ready to change and run. */
  function loadMake(draft: { text: string; settings: MakeSettings; attachments: Attachment[] } | null) {
    if (!draft) return;
    setMode('make');
    setText(draft.text);
    setSettings(draft.settings);
    setAttachments(draft.attachments);
    focusComposer();
  }
  const actions = {
    // More like this, Retry and Make again run at once as direct makes: no new plan, no extra Make, no conflict with an
    // open plan. Where they run is decided by the draft's own request.
    onRemake: (card: ChatCard, how: drafts.Remake) => {
      const request = project && drafts.remakeRequest(project, card, how);
      if (request) makeNow(latest(card).request, request.count, request);
    },
    // Load a result's exact prompt and settings into Make, to change one thing and run it.
    onReuse: (card: ChatCard) => project && loadMake(drafts.reuseDraft(card, project, app.tasks, settings)),
    onApproveReference: (name: string, asset: string | null) =>
      void projectsApi
        .choose(id, { reference: name, asset })
        .then(p => {
          putProject(p);
          app.toast(asset ? `Approved as ${name}'s reference` : `${name} has no approved reference now`);
        })
        .catch(e => app.toast((e as Error).message)),
    onPrepare: (card: ChatCard) =>
      needsNewPlan('Prepare a variation', () =>
        run('', () => projectsApi.repeat(id, card.id, latest(card).number, { fresh: true })),
      ),
    // Set-aside drafts come back together as one plan.
    onBringBack: (cards: ChatCard[]) =>
      needsNewPlan('Bring back', () =>
        run('', async () => {
          let view: Project | undefined;
          for (const [i, c] of cards.entries())
            view = await projectsApi.restore(id, c.id, latest(c).number, revisable(latest(c).request), i > 0);
          return view!;
        }),
      ),
  };
  const revise = (card: ChatCard, request: Record<string, unknown>) =>
    run('Saving', () => projectsApi.revise(id, card.id, latest(card).number, request));

  // A result handed over from elsewhere (viewer, Library, compare).
  useEffect(() => {
    const use = app.pendingUse;
    if (!use || !project) return;
    if (use.item.project && use.item.project !== id) return;
    app.clearPendingUse();
    if (use.intent === 'more' || use.intent === 'reuse') {
      const card = project.groups.flatMap(g => g.cards).find(c => c.id === use.item.job?.source?.card_id);
      if (card) use.intent === 'more' ? actions.onRemake(card, 'more') : actions.onReuse(card);
      return;
    }
    if (use.intent === 'check') {
      // The question and its reply appear at the end of the conversation: follow it there, never open at the top.
      scroll.followToEnd();
      return void ask(checkRequest(use.item), [use.item.asset]);
    }
    // Use as input is a plain attachment: it can revise a waiting plan or start one, as the words say.
    if (use.intent === 'input')
      setAttachments(list =>
        list.some(a => a.asset_id === use.item.asset)
          ? list
          : [...list, { key: use.item.asset, asset_id: use.item.asset, name: use.item.title, kind: use.item.kind }],
      );
    else {
      setContext({ type: 'using', item: use.item, intent: use.intent });
      // Keep the chosen source visibly anchored: highlight it where it lives in the stream.
      const source = use.item.job?.source?.card_id;
      if (source && use.item.job?.source?.chat_id === id) scroll.setFlash(source);
      else scroll.followToEnd();
    }
    setMode('ask');
    focusComposer();
  }, [app.pendingUse, project?.id]);

  return {
    composer,
    plan,
    status,
    styles: catalog ?? [],
    readyOf,
    pending,
    setPending,
    busy,
    problem,
    setProblem,
    queued,
    setQueued,
    replying,
    focusToken,
    run,
    ask,
    send,
    setAside,
    makeDirect,
    makePlan,
    draftText,
    actions,
    /** What the open plan's buttons do. */
    planActions: (group: ChatGroup) => ({
      onRevise: revise,
      onAskAbout: (card: ChatCard) => {
        setMode('ask');
        setContext({
          type: 'draft',
          card: card.id,
          revision: latest(card).number,
          title: titleOf(latest(card).request),
        });
        focusComposer();
      },
      onSetAside: () => void setAside(group),
      acknowledged: composer.acknowledged,
      // Kept after the turn on screen, so it can answer that turn's question (see `planStatus`).
      onAcknowledge: (key: string) => composer.acknowledge(key, status ? status.turn : ''),
      // The draft becomes an edit of the attached image right where it is: same place in the plan, same title and
      // words, the first image as its source and any others as references.
      onEditMyself: (card: ChatCard, ids: string[]) => {
        const edit = project && drafts.editOfImages(card, ids, project);
        if (edit)
          void revise(card, edit.request).then(ok => {
            if (ok)
              app.toast(
                `“${titleOf(latest(card).request)}” is now an edit of “${assetName(project!, edit.images[0]!, app.tasks)}”. Edits keep the source's shape.`,
              );
          });
      },
    }),
    /** What the buttons under a reply do. */
    messageActions: (message: ChatMessage) => ({
      // The same message runs again; it is not posted a second time.
      onRetry: () => {
        const m = last();
        if (project && m)
          void run('', () => projectsApi.send(project, { text: m.text, assets: m.assets, retry: true }));
      },
      // The last message sent goes back in the box, to change and send again.
      onEdit: () => {
        const m = last();
        if (m) draftText(m.text);
      },
      onContinue: () =>
        void ask('Continue where you stopped and finish the rest of my last request. Tell me what you finished.'),
      onMakeItMyself: () => project && loadMake(drafts.makeItMyselfDraft(project, settings, message)),
    }),
  };
}
