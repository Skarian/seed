import React, { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AccessSettings,
  CredentialCheck,
  CredentialsResponse,
} from '../shared/contracts/admin.js';
import {
  credentialDefinitions,
  type AdminSettings,
  type CredentialStatuses,
} from '../shared/credentials.js';
import { AdminLoras } from './admin-loras.js';
import { SectionHeading, card } from './lora-import.js';
import { api, keys, read } from './api.js';
import { navigate, type AdminSection } from './router.js';
import { useMode, useStore } from './store.js';
import { Badge, Button, Disclosure, Notice, TabPanel, Tabs, TextInput, cx } from './ui.js';

// Admin: the keys Seed uses, its LoRAs, and the addresses it answers on.

const settingsKey = ['admin'];
const accessKey = ['admin', 'access'];
const accessFields: Array<keyof AccessSettings> = ['localUrl', 'publicOrigin'];
/** A standalone link, a full touch target on phones. */
const link =
  'inline-flex items-center text-sm font-medium text-accent-ink hover:underline pointer-coarse:min-h-11';
const row = 'grid gap-3 p-4 sm:grid-cols-[minmax(0,220px)_1fr] sm:gap-6 sm:p-5';

/** A success line, or an error read out as an alert. */
const Result = ({ ok, children }: { ok: boolean; children: string }) => (
  <p role={ok ? 'status' : 'alert'} className={cx('text-sm', ok ? 'text-success' : 'text-danger')}>
    {children}
  </p>
);

type Provider = (typeof credentialDefinitions)[number];
/** One provider's key: save or replace it, test it, or remove it. Enter saves. */
function Credential({ provider, configured }: { provider: Provider; configured: boolean }) {
  const client = useQueryClient();
  const id = useId();
  const [value, setValue] = useState('');
  const store = (credentials: CredentialStatuses) =>
    client.setQueryData<AdminSettings>(settingsKey, (old) => old && { ...old, credentials });
  const path = `/admin/credentials/${provider.id}`;
  const run = useMutation({
    mutationFn: async (action: 'save' | 'remove' | 'check') => {
      if (action === 'check') {
        const checked = await api<CredentialCheck>(`${path}/check`, ['credentials'], { body: {} });
        store(checked.credentials);
        return 'Connection verified.';
      }
      const body = { value: action === 'remove' ? null : value };
      const saved = await api<CredentialsResponse>(path, ['credentials'], {
        method: 'PATCH',
        body,
      });
      store(saved.credentials);
      setValue('');
      // Workers, offers and Chat read these keys.
      for (const key of [keys.pool, keys.offers, keys.studio, ['chat-config']])
        void client.invalidateQueries({ queryKey: key });
      return action === 'remove' ? 'Key removed.' : 'Key saved.';
    },
  });
  const busy = run.isPending;
  return (
    <form
      className={row}
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim()) run.mutate('save');
      }}
    >
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">{provider.name}</h3>
          <Badge tone={configured ? 'success' : 'neutral'}>
            {configured ? 'Configured' : 'Not configured'}
          </Badge>
        </div>
        <p className="mt-1 text-sm text-muted">{provider.description}</p>
      </div>
      <div className="grid content-start gap-2">
        <label htmlFor={id} className="sr-only">
          {provider.name} API key
        </label>
        <div className="flex gap-2">
          <TextInput
            id={id}
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={value}
            disabled={busy}
            placeholder={configured ? 'Paste a replacement key' : 'Paste API key'}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" variant="primary" className="h-9" disabled={busy || !value.trim()}>
            {busy ? 'Working…' : 'Save key'}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
          <a
            href={provider.keyUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={cx(link, 'mr-3')}
          >
            Get API key ↗
          </a>
          {configured && (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => run.mutate('check')}>
                Test connection
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => run.mutate('remove')}
              >
                Remove key
              </Button>
            </>
          )}
        </div>
        {run.isSuccess && <Result ok>{run.data}</Result>}
        {run.error && <Result ok={false}>{run.error.message}</Result>}
      </div>
    </form>
  );
}

function Credentials() {
  const settings = useQuery({
    queryKey: settingsKey,
    queryFn: read<AdminSettings>('/admin', ['credentials', 'storage']),
  });
  const data = settings.data;
  return (
    <>
      <SectionHeading
        title="Credentials"
        description="Connect the services Seed uses. Keys are stored locally on this PC."
      />
      {settings.error && <Notice tone="danger">{settings.error.message}</Notice>}
      {data ? (
        <div className={cx(card, 'divide-y divide-line')}>
          {credentialDefinitions.map((provider) => (
            <Credential
              key={provider.id}
              provider={provider}
              configured={data.credentials[provider.id].configured}
            />
          ))}
        </div>
      ) : (
        !settings.error && (
          <p role="status" className="text-sm text-muted">
            Loading credentials…
          </p>
        )
      )}
      <Disclosure summary="Application storage" className="mt-6">
        <dl className="grid gap-1 text-sm">
          {[
            ['Configuration, keys, and LoRA metadata', data?.storage.config],
            ['Media and local LoRA files', data?.storage.data],
          ].map(([label, path]) => (
            <React.Fragment key={label}>
              <dt className="mt-1 text-muted">{label}</dt>
              <dd className="break-all font-mono">{path}</dd>
            </React.Fragment>
          ))}
        </dl>
      </Disclosure>
    </>
  );
}

/** The local address, and the remote one a tunnel serves. Seed only checks the host. */
function Access() {
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: accessKey,
    queryFn: read<AccessSettings>('/admin/access', accessFields),
  });
  const [typed, setTyped] = useState<string>();
  const save = useMutation({
    mutationFn: (publicOrigin: string | null) =>
      api<AccessSettings>('/admin/access', accessFields, {
        method: 'PATCH',
        body: { publicOrigin },
      }),
    onSuccess: (data) => {
      client.setQueryData(accessKey, data);
      setTyped(undefined);
    },
  });
  const data = settings.data;
  const heading = (
    <SectionHeading
      title="Access"
      description="Open Seed on your network or through your own secure tunnel."
    />
  );
  if (!data)
    return (
      <>
        {heading}
        {settings.error ? (
          <Notice
            tone="danger"
            action={
              <Button size="sm" onClick={() => void settings.refetch()}>
                Try again
              </Button>
            }
          >
            {settings.error.message}
          </Notice>
        ) : (
          <p role="status" className="text-sm text-muted">
            Loading access settings…
          </p>
        )}
      </>
    );
  const saved = data.publicOrigin ?? '';
  const value = typed ?? saved;
  const dirty = value.trim() !== saved;
  const removing = save.isPending && save.variables === null;
  return (
    <>
      {heading}
      <div className={cx(card, 'divide-y divide-line')}>
        <section className={row}>
          <h3 className="font-semibold">On this network</h3>
          <a
            href={data.localUrl}
            aria-label="Open Seed at its local address"
            className={cx(link, 'w-fit break-all font-mono')}
          >
            {data.localUrl}
          </a>
        </section>
        <form
          className={row}
          onSubmit={(event) => {
            event.preventDefault();
            if (dirty && value.trim()) save.mutate(value.trim());
          }}
        >
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="remote-url" className="font-semibold">
                Remote URL
              </label>
              <Badge tone={saved && !dirty ? 'success' : dirty ? 'warn' : 'neutral'}>
                {dirty ? 'Unsaved changes' : saved ? 'Address saved' : 'Not set'}
              </Badge>
            </div>
            <p className="mt-1 text-sm text-muted">
              The HTTPS address for your tunnel. Your local address keeps working.
            </p>
          </div>
          <div className="grid content-start gap-2">
            <TextInput
              id="remote-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={2048}
              placeholder="https://seed.example.com"
              aria-describedby="remote-url-help"
              value={value}
              disabled={save.isPending}
              onChange={(event) => {
                setTyped(event.target.value);
                save.reset();
              }}
            />
            <p id="remote-url-help" className="text-sm text-subtle">
              Configure your tunnel with sign-in protection outside Seed. Saving this URL does not
              create a tunnel or a login.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant="primary"
                disabled={save.isPending || !dirty || !value.trim()}
              >
                {save.isPending && !removing ? 'Saving…' : 'Save address'}
              </Button>
              {data.publicOrigin && (
                <Button
                  variant="danger-outline"
                  disabled={save.isPending}
                  onClick={() => save.mutate(null)}
                >
                  {removing ? 'Removing…' : 'Remove address'}
                </Button>
              )}
            </div>
            {save.error && <Result ok={false}>{save.error.message}</Result>}
            {save.isSuccess && (
              <Result ok>
                {save.variables === null
                  ? 'Address removed. Your local address still works.'
                  : 'Address saved. No restart needed.'}
              </Result>
            )}
          </div>
        </form>
      </div>
    </>
  );
}

/** After the workers dialog sent the user here for a key: the way back to their selection. */
function ReturnToWorkers() {
  const returning = useStore((state) => state.returnToWorkers);
  const workerClass = useStore((state) => state.workers.workerClass);
  const openWorkers = useStore((state) => state.openWorkers);
  if (!returning) return null;
  return (
    <Notice
      tone="neutral"
      role="status"
      className="mb-6"
      action={
        <Button size="sm" onClick={() => openWorkers(workerClass)}>
          Return to workers ↗
        </Button>
      }
    >
      Your worker selection is saved.
    </Notice>
  );
}

const sections: Array<{ value: AdminSection; label: string }> = [
  { value: 'credentials', label: 'Credentials' },
  { value: 'loras', label: 'LoRAs' },
  { value: 'access', label: 'Access' },
];
/** The section follows the address, so deep links and Back work while Admin is open. */
export function Admin({ section }: { section: AdminSection }) {
  const mode = useMode();
  return (
    <div className="mx-auto w-full max-w-[960px] px-4 pb-16 pt-6 sm:px-8 wide:pt-10">
      <header className="mb-6 max-wide:sr-only wide:mb-8">
        <p className="text-xs font-semibold uppercase tracking-[0.08em] text-subtle">Settings</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-[-0.025em]">Admin</h1>
        <p className="mt-1 text-muted">Your connections and creative tools.</p>
      </header>
      <ReturnToWorkers />
      <Tabs
        label="Admin sections"
        value={section}
        onValueChange={(value) => navigate(`/admin?section=${value}`, { replace: true })}
        tabs={sections}
      >
        <TabPanel value="credentials">
          <Credentials />
        </TabPanel>
        <TabPanel value="loras">
          <AdminLoras key={mode} />
        </TabPanel>
        <TabPanel value="access">
          <Access />
        </TabPanel>
      </Tabs>
    </div>
  );
}
