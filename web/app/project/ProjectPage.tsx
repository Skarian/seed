import { useMemo, useState } from 'react';
import { projects as projectsApi } from '../api.js';
import { putProject, useApp, useProject, useStoredState } from '../data.js';
import { Confirm, Dialog, LocalBoundary } from '../ui.js';
import { latest, titleOf, plural, estimateText } from '../format.js';
import { PlanCard } from './PlanCard.js';
import { ResultGroup } from './ResultGroup.js';
import { Composer } from './Composer.js';
import { ComputeSheet } from './ComputeSheet.js';
import { ResultsView } from './ResultsView.js';
import { approvedReferences } from '../../../shared/choices.js';
import { jobPhase } from '../../../shared/jobs.js';
import { BriefBar } from './Brief.js';
import { Header, RenameDialog, EmptyProject } from './ProjectHeader.js';
import { Message } from './Message.js';
import { isOpenPlan, buildTimeline } from './timeline.js';
import { planSeconds } from './planStatus.js';
import { useConversationScroll } from './useConversationScroll.js';
import { useAnnouncements } from './useAnnouncements.js';
import { useProjectActions } from './useProjectActions.js';
import * as drafts from './drafts.js';

/** One project: the conversation or its results, the composer and make bar, and the dialogs they open. */
export function ProjectPage({ id, view, focus }: { id: string; view: 'conversation' | 'results'; focus?: string }) {
  const app = useApp();
  const { project, error } = useProject(id);
  const announce = useAnnouncements(project);
  const scroll = useConversationScroll(project, view, focus, app.narrow);
  const page = useProjectActions(id, project, scroll);
  const { composer, plan, status, styles, pending, setPending, busy, problem, setProblem, queued, replying } = page;
  const { text, setText, mode, setMode, settings, setSettings, attachments, setAttachments, context, setContext } =
    composer;
  const [confirmDelete, setConfirmDelete] = useState(false),
    [renaming, setRenaming] = useState(false),
    [typing, setTyping] = useState(false);
  // A mixed plan makes its images first; clips, which take minutes each, get their own Make all.
  const mixed = Boolean(status && status.clips > 0 && status.images > 0);
  const imagesFirst = mixed && status && !status.planStale && !status.question && !status.unresolved;

  const timeline = useMemo(() => (project ? buildTimeline(project) : []), [project]);
  // Finished results fold away, all but the newest six, until the owner opens them.
  const completed = new Set(project?.jobs.filter(j => jobPhase(j) === 'completed').map(j => j.id));
  const finishedGroups = (project?.groups ?? []).filter(
    g =>
      (g.state === 'released' || g.state === 'stopped') &&
      g.cards.every(c => latest(c).decision !== 'approved' || latest(c).job_ids.every(j => completed.has(j))),
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const folded = new Set(finishedGroups.slice(0, -6).map(g => g.id));
  // A plan that failed to display cannot be approved blind: Make waits until it shows again.
  const [hiddenPlan, setHiddenPlan] = useState<string | null>(null);
  const planReady = plan && plan.state === 'reviewing' && !replying && hiddenPlan !== plan.id;
  const seconds = status?.selectedCards.length ? planSeconds(project!.jobs, status.selectedCards) : null;
  // On wide screens the board sits beside the conversation once there are results, unless the person turned that off.
  const [beside, setBeside] = useStoredState('seed.board.beside', false);
  const canSplit = app.split && Boolean(project?.jobs.length),
    split = canSplit && beside;

  // Without a project the header has nothing to rename, delete or split.
  const header = (
    <Header
      project={project}
      view={view}
      split={split}
      canSplit={canSplit}
      onBeside={setBeside}
      onRename={() => setRenaming(true)}
      onDelete={() => setConfirmDelete(true)}
    />
  );
  if (error && !project)
    return (
      <>
        {header}
        <div className="scroll">
          <div className="col">
            <div className="notice error" style={{ marginTop: 24 }}>
              This project could not be opened: {error}{' '}
              <div className="actions">
                <button className="btn small" onClick={() => app.go({ name: 'home' })}>
                  Go to your latest project
                </button>
              </div>
            </div>
          </div>
        </div>
      </>
    );
  return (
    <>
      <div className="sr-only" role="status" aria-live="polite">
        {announce}
      </div>
      {header}
      <div
        className="view-panel"
        role={split ? undefined : 'tabpanel'}
        id="project-view"
        aria-labelledby={split ? undefined : view === 'results' ? 'project-tab-results' : 'project-tab-conversation'}
      >
        {view === 'results' && project && !split ? (
          <ResultsView
            project={project}
            onAsk={text => {
              app.go({ name: 'project', id: project.id, view: 'conversation' });
              void page.ask(text);
            }}
            onChanged={putProject}
          />
        ) : (
          <div className={split ? 'split' : 'single'}>
            <div className={'convo' + (scroll.reading ? ' reading' : '')}>
              {project && (project.messages.length > 0 || project.brief) && (
                <BriefBar
                  project={project}
                  busy={replying || Boolean(busy)}
                  onSaved={putProject}
                  openDrafts={plan?.cards.length ?? 0}
                  onUpdateDrafts={() =>
                    void page.ask(
                      'I changed the brief. Update every open draft so it matches the brief now, change nothing else, and tell me exactly what changed in each one. Do not run anything.',
                    )
                  }
                />
              )}
              <div className="scroll" {...scroll.scrollProps}>
                <div className="col">
                  {!project ? (
                    <div className="stream">
                      <span className="statusline">
                        <span className="dot live" />
                        Opening…
                      </span>
                    </div>
                  ) : !timeline.length ? (
                    <EmptyProject making={mode === 'make'} onStarter={page.draftText} />
                  ) : (
                    <div className="stream" role="log" aria-label="Conversation" aria-relevant="additions">
                      {timeline.map(item => (
                        <LocalBoundary
                          key={item.type === 'message' ? item.message.id : item.group.id}
                          label={item.type === 'message' ? 'This message' : 'This plan or result'}
                          note={
                            item.type === 'message'
                              ? undefined
                              : 'Your drafts are saved; Make waits until the plan shows again.'
                          }
                          onFailed={
                            item.type === 'message'
                              ? undefined
                              : failed => {
                                  const g = item.group.id;
                                  setHiddenPlan(h => (failed ? g : h === g ? null : h));
                                }
                          }
                        >
                          {item.type === 'message' ? (
                            <Message
                              key={item.message.id}
                              message={item.message}
                              project={project}
                              planAfter={item.groupsAfter.some(isOpenPlan)}
                              {...page.messageActions(item.message)}
                            />
                          ) : isOpenPlan(item.group) ? (
                            <PlanCard
                              key={item.group.id}
                              project={project}
                              group={item.group}
                              readyOf={page.readyOf}
                              styles={styles}
                              busy={Boolean(busy) || replying}
                              selection={composer.selection}
                              onSelection={composer.setSelection}
                              flash={scroll.flash}
                              {...page.planActions(item.group)}
                            />
                          ) : (
                            <ResultGroup
                              key={item.group.id}
                              project={project}
                              group={item.group}
                              styles={styles}
                              collapsed={folded.has(item.group.id) && !expanded.has(item.group.id)}
                              onExpand={() => setExpanded(s => new Set([...s, item.group.id]))}
                              actions={page.actions}
                              flash={scroll.flash}
                            />
                          )}
                        </LocalBoundary>
                      ))}
                      {problem && (
                        <div className="notice error" role="alert">
                          {problem}{' '}
                          <button className="link" onClick={() => setProblem('')}>
                            Dismiss
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <div
                className="dock"
                onFocus={e => (e.target as HTMLElement).tagName === 'TEXTAREA' && setTyping(true)}
                onBlur={e => (e.target as HTMLElement).tagName === 'TEXTAREA' && setTyping(false)}
              >
                <div className="col">
                  {plan && status && (status.planStale || status.question) && (
                    <div className="notice" role="status" style={{ padding: '8px 12px', fontSize: '0.875rem' }}>
                      {status.planStale ? (
                        'Seed asked a question before changing the plan. The plan shows the earlier version until you answer.'
                      ) : (
                        <>Seed asked: “{status.question}” Answer below, or make the plan as it is.</>
                      )}
                    </div>
                  )}
                  {plan && status && !(app.narrow && typing) && (
                    <div className="makebar">
                      <button
                        className="sum"
                        onClick={() => {
                          const first = status.selectedCards[0];
                          if (first) scroll.setFlash(first.id);
                        }}
                        title="Show the selected drafts"
                      >
                        <b>
                          {plan.cards.length === 1 ? '' : 'Selected · '}
                          {status.makeNoun}
                        </b>
                        {plan.cards.length > 1
                          ? ` · ${status.selectedCards.length} of ${plan.cards.length} drafts`
                          : ''}
                        {seconds !== null ? ' · ' + estimateText(seconds) : ''}
                        {status.need?.billing
                          ? status.need.where === 'either'
                            ? ' · Seed PC or the running cloud GPU'
                            : ' · on the running cloud GPU'
                          : status.need?.needs
                            ? ' · needs a GPU'
                            : ''}{' '}
                        ›
                      </button>
                      {imagesFirst && (
                        <button
                          className="btn"
                          disabled={!planReady || Boolean(busy)}
                          onClick={() => page.makePlan()}
                          title="Clips take minutes each"
                        >
                          Make all
                        </button>
                      )}
                      <button
                        className={status.planStale || status.question || status.unresolved ? 'btn' : 'btn primary'}
                        disabled={!planReady || !status.selectedCards.length || Boolean(busy)}
                        onClick={() => page.makePlan(imagesFirst ? 'image' : undefined)}
                      >
                        {busy === 'Making'
                          ? 'Starting…'
                          : replying
                            ? 'Seed is replying…'
                            : status.planStale
                              ? 'Make this earlier version'
                              : status.question
                                ? 'Make as it is'
                                : status.unresolved
                                  ? status.anyway
                                  : mixed
                                    ? 'Make ' + plural(status.images, 'image')
                                    : 'Make ' + status.makeNoun}
                      </button>
                    </div>
                  )}
                  {queued && (
                    <div className="notice" role="status" style={{ padding: '8px 12px', fontSize: '0.875rem' }}>
                      Your message below sends as soon as Seed finishes this reply.{' '}
                      <button className="link" onClick={() => page.setQueued(false)}>
                        Don't send it
                      </button>
                    </div>
                  )}
                  <Composer
                    context={context}
                    onContext={setContext}
                    planOpen={Boolean(plan)}
                    castApproved={approvedReferences(project?.choices).length > 0}
                    mode={mode}
                    onMode={m => {
                      setMode(m);
                      if (m !== 'make') return;
                      if (context.type !== 'using') setContext({ type: plan ? 'plan' : 'talk' });
                      const next = drafts.settingsForMake(context, settings, attachments);
                      if (next) setSettings(next);
                    }}
                    text={text}
                    onText={setText}
                    attachments={attachments}
                    onAttachments={setAttachments}
                    settings={settings}
                    onSettings={setSettings}
                    styles={styles}
                    replying={replying}
                    disabled={
                      !project
                        ? 'Opening…'
                        : replying && mode === 'make'
                          ? 'Seed is still replying. Stop reply to make this now.'
                          : undefined
                    }
                    focusToken={page.focusToken}
                    queued={queued}
                    onQueue={() => page.setQueued(true)}
                    onSend={() => void page.send()}
                    onMake={page.makeDirect}
                    onStopReply={() => void page.run('', () => projectsApi.stopReply(id))}
                    onSetAside={() => void page.setAside()}
                  />
                </div>
              </div>
            </div>
            {split && project && (
              <ResultsView project={project} embedded onAsk={text => void page.ask(text)} onChanged={putProject} />
            )}
          </div>
        )}
      </div>
      {pending?.ask === 'gpu' && (
        <ComputeSheet
          key={pending.role + pending.action}
          role={pending.role}
          action={pending.action}
          seconds={pending.seconds}
          onClose={() => setPending(null)}
          onStarted={() => {
            setPending(null);
            void pending.then();
          }}
        />
      )}
      {pending?.ask === 'keep-plan' && (
        <Dialog
          title={
            plan
              ? `Keep ${plan.cards.length === 1 ? '“' + titleOf(latest(plan.cards[0]!).request) + '”' : 'your ' + plan.cards.length + ' waiting drafts'} for later?`
              : 'A plan is waiting'
          }
          onClose={() => setPending(null)}
          footer={
            <>
              <button className="btn" onClick={() => setPending(null)}>
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={async () => {
                  setPending(null);
                  // The waiting drafts are set aside first: the server starts no new plan while one is open.
                  if (!plan || (await page.setAside())) await pending.run();
                }}
              >
                Keep them and continue
              </button>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            <>{pending.label} starts a new plan. </>
            The waiting drafts stay listed under “Not run · kept as drafts” with their settings, and Bring back returns
            any of them. Nothing is made or deleted, and your message is kept.
          </p>
        </Dialog>
      )}
      {renaming && project && (
        <RenameDialog
          project={project}
          onClose={() => setRenaming(false)}
          onSaved={p => {
            putProject(p);
            app.refreshProjects();
            setRenaming(false);
          }}
        />
      )}
      {confirmDelete && project && (
        <Confirm
          title={`Delete “${project.title}”?`}
          danger
          action="Delete project"
          busy={Boolean(busy)}
          onClose={() => setConfirmDelete(false)}
          body={
            <>
              <p style={{ margin: 0 }}>The conversation and its plans are removed. Its results stay in your Library.</p>
              {(replying || project.jobs.some(j => !['completed', 'failed', 'cancelled'].includes(jobPhase(j)))) && (
                <p className="changed">
                  This project is still working. Stop the reply and wait for its results to finish before deleting.
                </p>
              )}
            </>
          }
          onConfirm={() =>
            void page.run('Deleting', async () => {
              await projectsApi.remove(id);
              app.refreshProjects();
              app.go({ name: 'home' });
            })
          }
        />
      )}
    </>
  );
}
