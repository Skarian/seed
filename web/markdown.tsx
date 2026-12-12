import { Streamdown, type Components } from 'streamdown';

// Assistant replies as Markdown. Safe links only, no raw HTML, images as their text, and no
// Streamdown controls. Loaded with Chat, so the rest of the app stays light.

const components: Components = {
  a: ({ href, children }) => (
    <a
      href={href && /^(https?:|mailto:|\/|#)/i.test(href) ? href : undefined}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  ),
  img: ({ alt }) => <span>{alt || 'Image'}</span>,
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};
export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <Streamdown
      className="markdown"
      mode={streaming ? 'streaming' : 'static'}
      isAnimating={streaming}
      controls={false}
      components={components}
      rehypePlugins={[]}
      skipHtml
    >
      {text}
    </Streamdown>
  );
}
