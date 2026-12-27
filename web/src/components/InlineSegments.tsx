// pattern: Imperative Shell
// Dispatches each tokenized segment to its renderer. The pure decisions
// live in externalMedia.ts and goodlinks.ts; the module as a whole composes
// several Imperative Shell components (AssetImage, BlockRef, PageLink,
// TodoCheckbox, TodoMeta, BlueskyEmbed, MermaidDiagram, QueryBlock,
// GoodlinksLink) that read React context, fetch, subscribe or navigate, so
// it's a shell rather than a pure rendering decision.
import { useContext } from "react";
import { CellMediaContext } from "../contexts";
import type { BlockSegment } from "../grammar/tokenize";
import { AssetImage } from "./AssetImage";
import { AssetLink } from "./AssetLink";
import { BlockRef } from "./BlockRef";
import { isBlueskyPostUrl } from "./bluesky";
import { BlueskyEmbed } from "./BlueskyEmbed";
import { cellMedia } from "./cellMediaCore";
import { CellMediaLabel } from "./CellMediaLabel";
import { CodeBlock } from "./CodeBlock";
import {
  isDeferredPdfHref, isPdfHref, isSafeHref, pdfLabelFromHref,
} from "./externalMedia";
import { goodlinksIdFromHref } from "./goodlinks";
import { GoodlinksLink } from "./GoodlinksLink";
import { MathSpan } from "./MathSpan";
import { MermaidDiagram } from "./MermaidDiagram";
import { PageLink } from "./PageLink";
import { PdfEmbed } from "./PdfEmbed";
import { QueryBlock } from "./QueryBlock";
import { TodoCheckbox } from "./TodoCheckbox";
import { TodoMeta } from "./TodoMeta";

export function InlineSegments({ segments, depth = 0 }:
    { segments: BlockSegment[]; depth?: number }) {
  return (
    <>
      {segments.map((seg, i) => (
        // The chip is always last, so by index it would remount, and shut
        // its open popover, when another device's edit adds a segment.
        <Segment key={seg.kind === "todo-meta" ? seg.kind : i} seg={seg}
                 depth={depth} />
      ))}
    </>
  );
}

function Segment({ seg, depth }: { seg: BlockSegment; depth: number }) {
  const target = useContext(CellMediaContext);
  const media = target === null ? null : cellMedia(seg, target);
  if (media !== null) {
    switch (media.kind) {
      case "code":
        return <CodeBlock lang={media.lang} code={media.code} />;
      case "link":
        return <a href={media.href} target="_blank" rel="noreferrer">{media.href}</a>;
      case "source":
        return <>{media.text}</>;
      default:
        return <CellMediaLabel media={media} />;
    }
  }
  switch (seg.kind) {
    case "text":
      return <>{seg.text}</>;
    case "linebreak":
      return <br />;
    case "inline-code":
      return <code className="inline-code">{seg.code}</code>;
    case "math":
      return <MathSpan tex={seg.tex} display={seg.display} />;
    case "page-ref":
      return <PageLink title={seg.title} tag={seg.tag} />;
    case "attribute":
      return (
        <span className="attribute">
          <PageLink title={seg.name} tag={false} />
        </span>
      );
    case "block-ref":
      return <BlockRef uid={seg.uid} depth={depth} />;
    case "image":
      return <AssetImage src={seg.src} alt={seg.alt} />;
    case "asset-link":
      return <AssetLink url={seg.url} sha={seg.sha} filename={seg.filename} />;
    case "pdf-embed":
      if (isPdfHref(seg.href)) {
        return (
          <PdfEmbed
            key={seg.href}
            href={seg.href}
            label={pdfLabelFromHref(seg.href)}
            deferred={isDeferredPdfHref(seg.href)}
          />
        );
      }
      if (!isSafeHref(seg.href)) return <>{seg.href}</>;
      return <a href={seg.href} target="_blank" rel="noreferrer">{seg.href}</a>;
    case "link": {
      const goodlinksId = goodlinksIdFromHref(seg.href);
      if (goodlinksId !== null) return <GoodlinksLink linkId={goodlinksId} label={seg.text} />;
      if (isPdfHref(seg.href)) {
        return (
          <PdfEmbed key={seg.href} href={seg.href} label={seg.text}
                    deferred={isDeferredPdfHref(seg.href)} />
        );
      }
      // A bare URL (text === href) asks for the embed; a labelled link
      // ([source](url)) is the author choosing a link, so it stays a link.
      if (seg.text === seg.href && isBlueskyPostUrl(seg.href)) return <BlueskyEmbed href={seg.href} />;
      if (!isSafeHref(seg.href)) return <>{seg.text}</>;
      return <a href={seg.href} target="_blank" rel="noreferrer">{seg.text}</a>;
    }
    case "bold":
      return <strong><InlineSegments segments={seg.children} depth={depth} /></strong>;
    case "italic":
      return <em><InlineSegments segments={seg.children} depth={depth} /></em>;
    case "strike":
      return <s><InlineSegments segments={seg.children} depth={depth} /></s>;
    case "highlight":
      return <mark className="highlight"><InlineSegments segments={seg.children} depth={depth} /></mark>;
    case "todo":
      return <TodoCheckbox done={seg.done} />;
    case "todo-meta":
      // the space keeps the text and the chip apart in the accessible text
      return <>{" "}<TodoMeta state={seg.state} due={seg.due} /></>;
    case "code-block":
      if (seg.lang === "mermaid") return <MermaidDiagram code={seg.code} />;
      return <CodeBlock lang={seg.lang} code={seg.code} />;
    case "quote":
      return (
        <span className="quote">
          <InlineSegments segments={seg.children} depth={depth} />
        </span>
      );
    case "query":
      return <QueryBlock expr={seg.expr} options={seg.options} depth={depth} />;
  }
}
