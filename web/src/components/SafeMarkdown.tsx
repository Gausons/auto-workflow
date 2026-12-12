import { useLayoutEffect, useRef } from 'react';
import { renderMarkdown } from './historyView.js';

export function SafeMarkdown({ content, className = '' }: { content: string; className?: string }) {
  const host = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (host.current) host.current.innerHTML = renderMarkdown(content); }, [content]);
  return <section ref={host} className={`history-markdown ${className}`} />;
}
