// pattern: Imperative Shell
// Click-to-edit page title. Enter/blur commit, Escape reverts.
// A commit POSTs /rename with allow_merge=false; a 409 means the title is
// taken, so ask (same in-app confirm dialog as Delete page) and
// retry with allow_merge=true. Daily notes are not editable (server
// rejects them too). The server is atomic, so any failure = clean revert.
// The page's views go to its new title by themselves, as they do for a rename
// made elsewhere.
import { useRef, useState, type RefObject } from "react";
import { ApiError } from "../api/client";
import { apiPost } from "../api/typedClient";
import type { CanonicalTitle, RawTitle } from "../api/brands";
import { followRename } from "../outline/followPages";
import { asRawTitle } from "../replica/titles";
import { dateForTitle } from "../replica/daily";
import { useConfirm } from "./ConfirmDialog";

export function PageTitle({ title, headingRef }: {
  title: CanonicalTitle;
  /** For giving a daily note's title the focus. */
  headingRef?: RefObject<HTMLHeadingElement | null>;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelledRef = useRef(false);
  // The title can change under the editor, with a rename made elsewhere.
  const editedRef = useRef(title);
  const editable = dateForTitle(title) === null;
  const { confirm, dialog } = useConfirm();

  const rename = async (newTitle: RawTitle, allowMerge: boolean) => {
    const r = await apiPost("/api/page/{title}/rename", {
      path: { title },
      body: { new_title: newTitle, allow_merge: allowMerge },
    });
    followRename(title, r.title, r.result === "merged");
  };

  const commit = async (value: string) => {
    setEditing(false);
    const newTitle = asRawTitle(value.trim());
    if (!newTitle || newTitle === editedRef.current) return;
    try {
      await rename(newTitle, false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const ok = await confirm(
          `Page "${newTitle}" already exists — merge this page into it?`,
          { confirmLabel: "Merge" });
        if (!ok) return;
        try {
          await rename(newTitle, true);
        } catch (retryError) {
          setError(String(retryError));
        }
        return;
      }
      setError(String(e));
    }
  };

  if (!editing) {
    const startEditing = () => {
      cancelledRef.current = false;
      editedRef.current = title;
      setError(null);
      setEditing(true);
    };
    return (
      <>
        {/* The affordance is a real button inside the heading:
          * an onClick on the <h1> itself was unreachable from the keyboard.
          * The heading keeps its place in the document outline and the button
          * inherits its type, so nothing moves visually. The button must stay
          * named by its content (the title), not a fixed aria-label: accname
          * computes an ancestor's name-from-content by walking children, and
          * a child with its own explicit name (aria-label) contributes THAT
          * name to the walk instead of its text -- so labelling this button
          * "Edit title" silently renamed the enclosing <h1> to "Edit title"
          * in every real browser (verified in Chromium; jsdom's accname
          * implementation does not reproduce this, so no unit test can pin
          * it down -- check with a real browser before changing this again).
          * That both broke the page's primary heading for screen readers and
          * failed WCAG 2.5.3 (visible label not in the accessible name). A
          * title containing a word like "Cancel" or "Merge" colliding with
          * an unrelated dialog's same-named button is instead handled by
          * scoping the colliding queries to their dialog. */}
        <h1 className={`page-title${editable ? " page-title-editable" : ""}`}
            ref={headingRef} tabIndex={editable ? undefined : -1}>
          {editable
            ? (
              <button type="button" className="page-title-edit"
                      onClick={startEditing}>
                {title}
              </button>
            )
            : title}
        </h1>
        {error !== null && <p className="error">{error}</p>}
        {dialog}
      </>
    );
  }
  return (
    <>
      <input className="page-title page-title-input" defaultValue={title}
             aria-label="Page title"
             autoFocus
             onKeyDown={(e) => {
               if (e.key === "Enter") {
                 e.preventDefault();
                 e.currentTarget.blur(); // commit runs in onBlur, exactly once
               } else if (e.key === "Escape") {
                 cancelledRef.current = true;
                 e.currentTarget.blur();
               }
             }}
             onBlur={(e) => {
               if (cancelledRef.current) {
                 cancelledRef.current = false;
                 setEditing(false);
                 return;
               }
               void commit(e.currentTarget.value);
             }} />
      {dialog}
    </>
  );
}
