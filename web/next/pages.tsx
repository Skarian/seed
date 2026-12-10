import React from 'react';
import { Generate } from './generate.js';
import { navigate, type AdminSection, type Route } from './router.js';
import { Library } from './library.js';
import { Button, Empty, TabPanel, Tabs, TextArea, cx, icons } from './ui.js';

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

function Page({ route }: { route: Route }) {
  if (route.page === 'chat') return <Chat chatId={route.chatId} />;
  if (route.page === 'library') return <Library />;
  if (route.page === 'admin') return <Admin section={route.section} />;
  return null;
}
/** Generate stays mounted, hidden, while another page shows. */
export const PageContent = ({ route }: { route: Route }) => (
  <>
    <Generate active={route.page === 'generate'} />
    <Page route={route} />
  </>
);
