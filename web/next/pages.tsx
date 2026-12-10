import React, { useState } from 'react';
import { workflowIds, type WorkflowId } from '../../shared/studio.js';
import { isVideoWorkflow } from '../../shared/workflows.js';
import { usePool, useStudio } from './api.js';
import { money, spend, workflowNames } from './format.js';
import { Dialog } from './overlays.js';
import { navigate, type AdminSection, type Route } from './router.js';
import { useStore } from './store.js';
import { Button, Empty, Field, Select, TabPanel, Tabs, TextArea, cx, icons } from './ui.js';

// Placeholders that establish layout and type. Each area replaces its own in a later phase.
const page = 'mx-auto w-full max-w-[1200px] px-4 pb-16 pt-6 sm:px-8 wide:pt-10';
function Header(props: { title: string; description: string; children?: React.ReactNode }) {
  return (
    <header
      className={cx(
        'mb-6 flex flex-wrap items-end justify-between gap-4 wide:mb-8',
        !props.children && 'max-wide:mb-0',
      )}
    >
      {/* Phones show the title in the app bar. */}
      <div className="max-wide:sr-only">
        <h1 className="text-2xl font-semibold tracking-[-0.025em]">{props.title}</h1>
        <p className="mt-1 text-muted">{props.description}</p>
      </div>
      {props.children}
    </header>
  );
}
const chip = (on: boolean) =>
  cx(
    'h-8 rounded-full border px-3 text-sm font-medium transition-colors',
    on ? 'border-fg bg-fg text-canvas' : 'border-line-strong text-muted hover:text-fg',
  );

const hints: Record<WorkflowId, string> = {
  'text-to-image': 'From a prompt',
  'image-to-image': 'Edit a picture',
  'text-to-video': 'From a prompt',
  'reference-to-video': 'From images and clips',
};
function Generate() {
  const [workflow, setWorkflow] = useState<WorkflowId>('text-to-image');
  const prompt = useStore((state) => state.drafts[workflow].request.prompt);
  const changeDraft = useStore((state) => state.changeDraft);
  const offline = useStudio().isError;
  const video = isVideoWorkflow(workflow);
  return (
    <div className={page}>
      <Header title="Generate" description="Describe a shot and render it on your GPU workers." />
      <div className="grid gap-10 lg:grid-cols-[400px_minmax(0,1fr)]">
        <section aria-label={workflowNames[workflow]} className="grid content-start gap-6">
          <div className="grid grid-cols-2 gap-2">
            {workflowIds.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === workflow}
                onClick={() => setWorkflow(id)}
                className={cx(
                  'rounded-md border px-3 py-2.5 text-left transition-colors',
                  id === workflow
                    ? 'border-accent bg-accent-soft'
                    : 'border-line bg-surface hover:border-line-strong',
                )}
              >
                <span className="block font-medium">{workflowNames[id]}</span>
                <span className="text-sm text-muted">{hints[id]}</span>
              </button>
            ))}
          </div>
          <Field label="Prompt" hint="Subject, setting, light and lens. Plain sentences work best.">
            <TextArea
              rows={6}
              value={prompt}
              placeholder={
                video ? 'A slow dolly through a misty pine forest…' : 'A lighthouse at dusk…'
              }
              onChange={(event) => changeDraft(workflow, { prompt: event.target.value })}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Aspect">
              <Select defaultValue="16:9">
                <option>16:9</option>
                <option>9:16</option>
              </Select>
            </Field>
            <Field label="Resolution">
              <Select defaultValue="hd">
                <option value="hd">1280 × 720</option>
                <option value="fhd">1920 × 1080</option>
              </Select>
            </Field>
          </div>
          <Button variant="primary" size="lg" disabled={!prompt.trim() || offline}>
            Create {video ? 'video' : 'image'} ↗
          </Button>
          {offline && (
            <p role="alert" className="text-sm text-warn">
              Seed is unavailable. Reconnecting…
            </p>
          )}
        </section>
        <section
          aria-label="Results"
          className="grid min-h-80 place-items-center rounded-lg bg-panel"
        >
          <Empty icon={icons.generate} title="Nothing rendered yet">
            New {video ? 'videos' : 'images'} appear here as they finish, and every one is kept in
            your Library.
          </Empty>
        </section>
      </div>
    </div>
  );
}

function Library() {
  const [kind, setKind] = useState('All media');
  return (
    <div className={page}>
      <Header title="Library" description="Everything you have made, newest first.">
        <div className="flex flex-wrap gap-2">
          {['All media', 'Images', 'Videos', 'Audio'].map((label) => (
            <button
              key={label}
              type="button"
              aria-pressed={kind === label}
              className={chip(kind === label)}
              onClick={() => setKind(label)}
            >
              {label}
            </button>
          ))}
        </div>
      </Header>
      <Empty
        icon={icons.library}
        title="Your library is empty"
        action={<Button onClick={() => navigate('/')}>Start generating</Button>}
      >
        Finished images and videos collect here, ready to favorite, sort into collections or use as
        references.
      </Empty>
    </div>
  );
}

function Chat({ chatId }: { chatId?: string }) {
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-52px)] w-full max-w-[760px] flex-col px-4 pb-6 wide:min-h-dvh">
      <div className="grid flex-1 place-items-center">
        <Empty icon={icons.chat} title={chatId ? 'Opening chat' : 'Start a chat'}>
          Talk through a film or an image set. The assistant drafts requests, and nothing runs until
          you approve it.
        </Empty>
      </div>
      <div className="rounded-lg border border-line-strong bg-surface p-2 shadow-float">
        <TextArea
          aria-label="Message"
          rows={2}
          placeholder="Describe what you want to make…"
          className="min-h-0! resize-none! border-transparent! shadow-none focus-visible:ring-0!"
        />
        <div className="flex justify-end">
          <Button variant="primary" disabled>
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}

const sections: Array<{ value: AdminSection; label: string; text: string }> = [
  { value: 'credentials', label: 'Credentials', text: 'API keys for Vast, RunPod and Civitai.' },
  { value: 'loras', label: 'LoRAs', text: 'Import, edit and remove LoRAs.' },
  { value: 'access', label: 'Access', text: 'The addresses Seed answers on.' },
];
function Admin({ section }: { section: AdminSection }) {
  return (
    <div className={page}>
      <Header title="Admin" description="Keys, models and access for this Seed." />
      <Tabs
        label="Admin sections"
        value={section}
        onValueChange={(value) => navigate(`/admin?section=${value}`, { replace: true })}
        tabs={sections}
      >
        {sections.map((item) => (
          <TabPanel key={item.value} value={item.value}>
            <Empty icon={icons.admin} title={item.label}>
              {item.text}
            </Empty>
          </TabPanel>
        ))}
      </Tabs>
    </div>
  );
}

export function PageContent({ route }: { route: Route }) {
  if (route.page === 'chat') return <Chat chatId={route.chatId} />;
  if (route.page === 'library') return <Library />;
  if (route.page === 'admin') return <Admin section={route.section} />;
  return <Generate />;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-sunken px-3.5 py-3">
      <div className="text-sm text-muted">{label}</div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums tracking-[-0.01em]">{value}</div>
    </div>
  );
}
export function WorkersDialog() {
  const workers = useStore((state) => state.workers);
  const setWorkers = useStore((state) => state.setWorkers);
  const summary = usePool().data?.summary;
  return (
    <Dialog
      title="GPU workers"
      description="Dedicated workers for your images and videos."
      size="lg"
      onClose={() => setWorkers({ open: false })}
    >
      <div className="mb-6 grid grid-cols-3 gap-2">
        <Stat label="Rented" value={summary ? String(summary.active) : '—'} />
        <Stat label="Hourly" value={summary ? `${money(summary.hourly)}/hr` : '—'} />
        <Stat label="Spent" value={summary ? spend(summary.estimated_spend) : '—'} />
      </div>
      <Tabs
        label="GPU worker views"
        value={workers.tab}
        onValueChange={(tab) => setWorkers({ tab: tab === 'add' ? 'add' : 'workers' })}
        tabs={[
          { value: 'workers', label: 'Workers' },
          { value: 'add', label: 'Add workers' },
        ]}
      >
        <TabPanel value="workers">
          <Empty icon={icons.gpu} title="No workers running">
            Rent a GPU, or turn on This PC, to start generating.
          </Empty>
        </TabPanel>
        <TabPanel value="add">
          <Empty icon={icons.plus} title="Add workers">
            Offers from Vast and RunPod appear here.
          </Empty>
        </TabPanel>
      </Tabs>
    </Dialog>
  );
}

export function ActivityDialog() {
  const close = useStore((state) => state.setActivityOpen);
  return (
    <Dialog
      title="Activity"
      description="Generations, workers and LoRA imports."
      size="md"
      onClose={() => close(false)}
    >
      <Empty icon={icons.activity} title="Nothing running">
        Requests and workers show up here while they work.
      </Empty>
    </Dialog>
  );
}
