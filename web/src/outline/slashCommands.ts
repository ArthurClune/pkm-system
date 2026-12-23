// pattern: Functional Core
// Static command list + text transforms for the `/` command menu (detection
// lives in autocomplete.ts's "command" AcContext kind). Each command consumes
// the "/query" trigger text and rewrites the surrounding block content; the
// fence format matches tokenize.ts's parseFence (```lang\ncode\n```) and TODO
// markers are read and written by grammar/todo.ts, so round-tripping through
// the renderer stays consistent.
//
// /text inserts a "text block": a fence with no language tag. parseFence
// turns a lang-less fence (```\n...\n```) into a code-block with lang null,
// which CodeBlock renders unhighlighted — that's the plain/verbatim text
// block. If the content is already a whole fence (any language, e.g. a
// Python block), /text unwraps it first so the result isn't double-fenced.
import type { HeadingLevel } from "../api/ops";
import { isoDate } from "../grammar/isoDate";
import { caretAfterEdit, newTodo } from "../grammar/todo";
import { titleForDate } from "../replica/daily";
import type { AcContext } from "./autocomplete";
import { snapCaret } from "./keyEdits";

export const SLASH_COMMANDS = [
  { name: "text", label: "text" },
  { name: "todo", label: "to-do" },
  { name: "table", label: "table" },
  // Renders live from the page's heading blocks; the macro text
  // is all that is ever stored, exactly like {{table}}.
  { name: "toc", label: "table of contents" },
  { name: "python", label: "python code block" },
  // "shell" not "bash": hljs's shell grammar highlights $-prefixed session
  // transcripts, which is what these blocks usually hold.
  { name: "shell", label: "shell code block" },
  { name: "javascript", label: "javascript code block" },
  { name: "mermaid", label: "mermaid diagram" },
  { name: "upload", label: "upload file…" },
  { name: "h1", label: "heading 1" },
  { name: "h2", label: "heading 2" },
  { name: "h3", label: "heading 3" },
  { name: "normal", label: "normal text" },
  { name: "query-and", label: "query (and)" },
  { name: "query-or", label: "query (or)" },
  { name: "query-and-not", label: "query (and not)" },
  // Daily-note link shortcuts. applySlashCommand takes the
  // current date from the shell (clock reads are I/O, so the core never
  // calls new Date() itself).
  { name: "today", label: "link to today" },
  { name: "tomorrow", label: "link to tomorrow" },
  { name: "date", label: "link to a date…" },
  { name: "goodlinks", label: "link to goodlinks copy" },
  { name: "link-local-file", label: "link to local file…" },
] as const;

/** Every command name SLASH_COMMANDS lists. applySlashCommand's switch and
 * planPick take it, so the compiler checks their cases. */
export type SlashCommandName = (typeof SLASH_COMMANDS)[number]["name"];

export interface SlashCommand {
  name: SlashCommandName;
  label: string;
}

/** Commands that set a block's heading field (a SetHeadingOp) rather than
 * transforming its text. `null` ("normal") always clears the heading; 1-3
 * are resolved through resolveHeading so picking the block's current
 * heading again toggles it back to plain text. */
const HEADING_COMMANDS: Partial<Record<SlashCommandName, HeadingLevel | null>> = {
  h1: 1, h2: 2, h3: 3, normal: null,
};

/** What heading a /hN or /normal pick should set, given the block's current
 * heading. Returns undefined for commands that aren't heading commands (the
 * caller should fall back to a plain text transform). */
export function resolveHeading(
  command: SlashCommandName, current: HeadingLevel | null,
): HeadingLevel | null | undefined {
  const target = HEADING_COMMANDS[command];
  if (target === undefined) return undefined;
  return target === null ? null : current === target ? null : target;
}

export function matchSlashCommands(query: string): SlashCommand[] {
  const q = query.toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(q));
}

const WHOLE_FENCE_RE = /^```(\S*)\n([\s\S]*)\n```$/;

function unwrapFence(content: string): { text: string; cursor: number } {
  const m = WHOLE_FENCE_RE.exec(content);
  const text = m ? m[2] : content;
  return { text, cursor: text.length };
}

function wrapFence(content: string, lang: string): { text: string; cursor: number } {
  const text = "```" + lang + "\n" + content + "\n```";
  return { text, cursor: text.length - 4 }; // right before the closing "\n```"
}

/** `content` as a todo due on `now`'s day, the caret staying beside what
 * followed it at `at`. */
function dueTodo(content: string, at: number, now: Date): { text: string; cursor: number } {
  const text = newTodo(content, isoDate(now));
  return { text, cursor: caretAfterEdit(content, text, at) };
}

/** {{query: ...}} expression skeletons per command, operands left as bare
 * "A" / "B" placeholders (not [[A]] / [[B]] page links -- real
 * [[...]] tokens get ref-indexed and their pages auto-created the moment
 * the block's draft flushes, even if the user never edits the placeholder.
 * The user replaces "A" / "B" with real [[Page]] links (see queryPlaceholder
 * below and docs/keyboard.md); until then the query is invalid syntax and
 * QueryBlock surfaces the server's parse error, same as any other malformed
 * {{query: ...}} the user might type by hand. The clause skeleton itself
 * must still match the server's parse_query grammar (server/src/pkm/server/
 * query.py) once real [[Page]] operands are dropped in. */
type QueryCommand = "query-and" | "query-or" | "query-and-not";
const QUERY_EXPRESSIONS: Record<QueryCommand, string> = {
  "query-and": "{and: A B}",
  "query-or": "{or: A B}",
  "query-and-not": "{and: A {not: B}}",
};

function queryPlaceholder(command: QueryCommand, content: string): { text: string; cursor: number } {
  if (content.trim()) return { text: content, cursor: content.length };
  const text = "{{query: " + QUERY_EXPRESSIONS[command] + "}}";
  return { text, cursor: text.length };
}

/** A block whose whole text is a render macro ({{table}}, {{toc}}): only an
 * otherwise-empty block becomes one, so picking the command mid-sentence
 * strips the trigger and leaves the prose alone. */
function macro(content: string, text: string): { text: string; cursor: number } {
  return content.trim()
    ? { text: content, cursor: content.length }
    : { text, cursor: text.length };
}

/** Insert a "text block": a lang-less fence wrapping the content, cursor
 * placed inside it. Unwraps first if the content is already a whole fence
 * (of any language) so re-running /text (or converting a code block) doesn't
 * double-fence it. */
function textBlock(content: string): { text: string; cursor: number } {
  return wrapFence(unwrapFence(content).text, "");
}

/** Insert a [[daily-note]] link for `d` at `at`, cursor after the link. */
function dailyLink(content: string, at: number, d: Date): { text: string; cursor: number } {
  const link = `[[${titleForDate(d)}]]`;
  const text = content.slice(0, at) + link + content.slice(at);
  return { text, cursor: at + link.length };
}

/** The text with the "/query" trigger before `caret` removed, and the
 * offset where the "/" was: what the commands that hand off to a picker
 * (/upload, /date, /goodlinks, /link-local-file) leave behind them. */
export function stripTrigger(text: string, caret: number,
                             ctx: AcContext): { text: string; at: number } {
  const at = ctx.start - 1;
  return { text: text.slice(0, at) + text.slice(snapCaret(text, caret)), at };
}

/** Remove the "/query" trigger and apply `command`'s transform to what's
 * left. Heading commands (h1/h2/h3/normal) have no text transform of their
 * own: the heading field itself is set separately via resolveHeading and a
 * SetHeadingOp. The commands that hand off to a picker (upload, date,
 * goodlinks, link-local-file) leave only the stripped text. */
export function applySlashCommand(
  text: string, cursor: number, ctx: AcContext, command: SlashCommandName,
  now: Date,
): { text: string; cursor: number } {
  const content = stripTrigger(text, cursor, ctx).text;
  switch (command) {
    case "text": return textBlock(content);
    case "todo": return dueTodo(content, ctx.start - 1, now);
    case "table": return macro(content, "{{table}}");
    case "toc": return macro(content, "{{toc}}");
    case "python": case "shell": case "javascript": case "mermaid":
      return wrapFence(content, command);
    case "query-and": case "query-or": case "query-and-not":
      return queryPlaceholder(command, content);
    case "today": return dailyLink(content, ctx.start - 1, now);
    case "tomorrow":
      return dailyLink(content, ctx.start - 1,
        new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    case "h1": case "h2": case "h3": case "normal":
    case "upload": case "date": case "goodlinks": case "link-local-file":
      return { text: content, cursor: content.length };
    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
}

/** What picking a command row does to the block. `text` is a transform (and,
 * for a heading command, `heading` is the level to set; undefined when the
 * command is not a heading command). The others strip the trigger and leave
 * the rest to a picker the shell opens, in the order the shell runs them. */
export type SlashPick =
  | { kind: "text"; text: string; cursor: number;
      heading: HeadingLevel | null | undefined }
  | { kind: "todo"; text: string; cursor: number }
  | { kind: "date-picker"; text: string; at: number }
  | { kind: "hand-off"; text: string; at: number;
      to: "upload" | "goodlinks" | "local-file" };

export function planPick(
  command: SlashCommandName, text: string, caret: number, ctx: AcContext,
  heading: HeadingLevel | null, now: Date,
): SlashPick {
  switch (command) {
    case "upload": return { kind: "hand-off", ...stripTrigger(text, caret, ctx), to: "upload" };
    case "goodlinks":
      return { kind: "hand-off", ...stripTrigger(text, caret, ctx), to: "goodlinks" };
    case "link-local-file":
      return { kind: "hand-off", ...stripTrigger(text, caret, ctx), to: "local-file" };
    case "todo":
      return { kind: "todo", ...applySlashCommand(text, caret, ctx, command, now) };
    case "date": return { kind: "date-picker", ...stripTrigger(text, caret, ctx) };
    default:
      return { kind: "text", ...applySlashCommand(text, caret, ctx, command, now),
               heading: resolveHeading(command, heading) };
  }
}
