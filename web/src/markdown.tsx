import type { ReactNode } from 'react';

// Messages are Markdown (CHAT-005): bold, italic, code, quotes, lists, links. Rendered as React elements, never as
// HTML, so nothing a person types can inject markup. A mention is `<@userId>`, shown as the person's name.

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|_[^_\n]+_)|(\[[^\]\n]+\]\([^)\s]+\))|(<@[A-Za-z0-9_.-]+>)|(https?:\/\/[^\s<>"')]+)|(@canal\b)/g;

function safeHref(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function inline(text: string, nameOf: (id: string) => string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const key = `${keyBase}-${i++}`;
    const [token] = m;
    if (m[1]) out.push(<code key={key}>{token.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    else if (m[3]) out.push(<em key={key}>{token.slice(1, -1)}</em>);
    else if (m[4]) {
      const [, label, url] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token) ?? [];
      const href = url ? safeHref(url) : null;
      out.push(
        href ? (
          <a key={key} href={href} target="_blank" rel="noreferrer noopener">
            {label}
          </a>
        ) : (
          token
        ),
      );
    } else if (m[5])
      out.push(
        <span key={key} className="ch-mention">
          @{nameOf(token.slice(2, -1))}
        </span>,
      );
    else if (m[6]) {
      const href = safeHref(token);
      out.push(
        href ? (
          <a key={key} href={href} target="_blank" rel="noreferrer noopener">
            {token}
          </a>
        ) : (
          token
        ),
      );
    } else
      out.push(
        <span key={key} className="ch-mention">
          @canal
        </span>,
      );
    last = at + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text, nameOf }: { text: string; nameOf: (id: string) => string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (line.startsWith('```')) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
      i++;
      blocks.push(
        <pre key={i}>
          <code>{body.join('\n')}</code>
        </pre>,
      );
    } else if (line.startsWith('> ')) {
      const body: string[] = [];
      while (i < lines.length && lines[i].startsWith('> ')) body.push(lines[i++].slice(2));
      blocks.push(<blockquote key={i}>{inline(body.join(' '), nameOf, `q${i}`)}</blockquote>);
    } else if (/^([-*]|\d+\.) /.test(line)) {
      const ordered = /^\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && /^([-*]|\d+\.) /.test(lines[i]))
        items.push(lines[i++].replace(/^([-*]|\d+\.) /, ''));
      // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one message are rendered once and never reordered
      const li = items.map((x, k) => <li key={`${i}-${k}`}>{inline(x, nameOf, `l${i}-${k}`)}</li>);
      blocks.push(ordered ? <ol key={i}>{li}</ol> : <ul key={i}>{li}</ul>);
    } else {
      blocks.push(<p key={i}>{inline(line, nameOf, `p${i}`)}</p>);
      i++;
    }
  }
  return <div className="ch-md">{blocks}</div>;
}
