import React from 'react';
import { Admin } from './admin.js';
import { Chat } from './chat.js';
import { Generate } from './generate.js';
import type { Route } from './router.js';
import { Library } from './library.js';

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
